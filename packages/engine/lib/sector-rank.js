'use strict';

/**
 * 板块打分 —— 从线上 core/sectors/ranker.js 逐行移植（端侧化第 ②a 阶段）。
 *
 * 口径与线上一致，不要在这里「顺手改」：
 *   strength = changePct 0.35 + mainNetInflow 0.30 + amount 0.20 + speed 0.15
 *              四维走 norm()（p5/p95 截断的稳健 min-max），缺值取该列中位数，
 *              整列无有效值 → 中性 0.5（不是 0）。
 *   heat     = changePct 0.40 + limitUpCount 0.25 + upRatio 0.20 + speed 0.15
 *              changePct / limitUpCount / speed 走 signedRankColumn（零线分带排名），
 *              upRatio 是 0..1 占比，原值即分。权重只在非 null 维之间重归一化。
 *
 * 为什么 heat 不用 norm()：板块涨幅列极度偏态，p95 可能只有 -0.001，
 * (v-lo)/(hi-lo) 会把几乎所有上涨板块 clamp 成 1.0，这一维就没有区分度了。
 * rank 归一化只看排第几，不受分布形状影响。
 *
 * 零依赖、无 IO，probe 可以直接 require 跑。
 */

const SECTOR_STRENGTH_WEIGHTS = Object.freeze({
  changePct: 0.35,
  mainNetInflow: 0.3,
  amount: 0.2,
  speed: 0.15,
});

const SECTOR_HEAT_WEIGHTS = Object.freeze({
  changePct: 0.4,
  limitUpCount: 0.25,
  upRatio: 0.2,
  speed: 0.15,
});

const HEAT_DIMS = Object.freeze(['changePct', 'limitUpCount', 'upRatio', 'speed']);
const HEAT_RAW_DIMS = Object.freeze(['upRatio']);
const HEAT_SIGNED_DIMS = Object.freeze(['changePct', 'limitUpCount', 'speed']);

/** 缺省数值（只用于权重表这类「没有就用 0」的场合）。 */
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** 严格数值：null/undefined/''/NaN → null（用来区分「没有数据」与「数据就是 0」）。 */
function rawNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 已排序数组的分位数（线性插值）。 */
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function median(arr) {
  if (!arr.length) return 0;
  return percentile(arr, 0.5);
}

/**
 * 这一列是否携带真实信号。
 * 全空 → false；全 0 → false（数据源没给，不是「所有板块恰好都是 0」）。
 * 全列都是同一个非 0 值 → true，交给 norm() 的退化分支取中位数 0.5。
 */
function columnHasSignal(values) {
  const arr = (values || []).map(rawNum).filter((v) => v !== null);
  if (!arr.length) return false;
  return arr.some((v) => v !== 0);
}

/**
 * 稳健 min-max：p5/p95 截断到 [0,1]；全部相同 → 中性 0.5；x 缺失 → 中位数。
 *
 * 缺值一律走 rawNum()：Number(null) === 0、Number('') === 0，用 Number.isFinite(Number(v))
 * 过滤会把「缺值」当成「真的等于 0」混进分位数组，p5/p95 一起被压到 0，
 * 该维退化成常量 0.5，权重白吃。
 */
function norm(values, x) {
  const arr = (values || []).map(rawNum).filter((v) => v !== null).sort((a, b) => a - b);
  if (!arr.length) return 0.5;
  const xv = rawNum(x);
  const v = xv === null ? median(arr) : xv;
  const lo = percentile(arr, 0.05);
  const hi = percentile(arr, 0.95);
  if (hi - lo < 1e-9) return 0.5;
  const out = (v - lo) / (hi - lo);
  return Math.max(0, Math.min(1, out));
}

/** 升序排名 → 值到 [0,1] 的映射，并列段取平均名次。leaveGap=true 时除以 n 而非 n-1。 */
function rankSpread(arr, { leaveGap = false } = {}) {
  const n = arr.length;
  const out = new Map();
  if (!n) return out;
  if (n === 1) {
    out.set(arr[0], leaveGap ? 0 : 0.5);
    return out;
  }
  const denom = leaveGap ? n : n - 1;
  const sorted = [...arr].sort((a, b) => a - b);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && sorted[j + 1] === sorted[i]) j += 1;
    out.set(sorted[i], ((i + j) / 2) / denom);
    i = j + 1;
  }
  return out;
}

/** 百分位排名归一化（heat 专用，不用 p5/p95 clamp）。并列取平均名次。 */
function rankColumn(values) {
  const arr = (values || []).map(rawNum).filter((v) => v !== null);
  if (!arr.length) return { n: 0, scoreOf: new Map() };
  return { n: arr.length, scoreOf: rankSpread(arr) };
}

/**
 * 有方向维度的排名列：涨了的正值在 [1/n_pos, 1] 内排名，没涨的非正值压在
 * 正下方一小段 [0, 1/n_pos) 里按自身次序细分（留格，保证严格低于任何上涨板块）。
 */
function signedRankColumn(values) {
  const arr = (values || []).map(rawNum).filter((v) => v !== null);
  const pos = arr.filter((v) => v > 0);
  const non = arr.filter((v) => v <= 0);
  return {
    posN: pos.length,
    posOf: rankSpread(pos),
    nonN: non.length,
    nonOf: rankSpread(non, { leaveGap: true }),
  };
}

/** 取某列某个值的 rank 归一化分。没有数据 → null。 */
function normRank(col, x) {
  const n = col?.n || 0;
  if (!n) return null;
  const xv = rawNum(x);
  if (xv === null) return null;
  const hit = col.scoreOf.get(xv);
  return hit === undefined ? null : hit;
}

/** 取有方向维度某行的分。整列没有任何正值 → 返回 null，让权重摊给其它维度。 */
function signedRankScore(col, x) {
  const posN = col?.posN || 0;
  if (!posN) return null;
  const xv = rawNum(x);
  if (xv === null) return null;
  if (xv > 0) {
    const r = col.posOf.get(xv);
    if (r === undefined) return null;
    return 1 / posN + (1 - 1 / posN) * r;
  }
  const f = col.nonOf.get(xv);
  return (1 / posN) * (f === undefined ? 0 : f);
}

/**
 * 板块综合强度 0..1：对全样本做 norm 后加权。
 * @param {any} sector Sector 对象
 * @param {{changePct?:number[], mainNetInflow?:number[], amount?:number[], speed?:number[]}} ctx 全样本上下文
 */
function sectorStrength(sector, ctx = {}) {
  const w = SECTOR_STRENGTH_WEIGHTS;
  const parts = {
    changePct: norm(ctx.changePct || [], sector.changePct),
    mainNetInflow: norm(ctx.mainNetInflow || [], sector.mainNetInflow),
    amount: norm(ctx.amount || [], sector.amount),
    speed: norm(ctx.speed || [], sector.speed),
  };
  const total = w.changePct * parts.changePct
    + w.mainNetInflow * parts.mainNetInflow
    + w.amount * parts.amount
    + w.speed * parts.speed;
  return Math.max(0, Math.min(1, total));
}

/**
 * 板块「今日热度」批量打分：必须拿全样本（同一批 rows）算，分位数/排名才有意义。
 *
 * marketStale（休市快照）时 speed 整维缺失：涨速只在盘中有意义，收盘快照上是噪声。
 * 缺失维度策略：该维 parts[k] = null，权重只在非 null 维度间重归一化
 * （heatEffective 里非 null 项之和恒为 1）；所有维度都缺 → heat = null（排到最后，不是 0 分）。
 *
 * @param {any[]} rows 同一批全样本板块行
 * @param {{marketStale?:boolean}} [opts]
 * @returns {Array<{heat:number|null, heatParts:object, heatWeights:object, heatEffective:object, heatMissing:string[]}>}
 */
function sectorHeat(rows, { marketStale = false } = {}) {
  const arr = Array.isArray(rows) ? rows : [];
  if (!arr.length) return [];

  const w = SECTOR_HEAT_WEIGHTS;

  const upRatioOf = (s) => {
    const up = rawNum(s?.upCount);
    const down = rawNum(s?.downCount);
    if (up === null || down === null) return null;
    const den = up + down;
    if (!(den > 0)) return null;
    return up / den;
  };

  const rawCols = {
    changePct: arr.map((s) => rawNum(s?.changePct)),
    speed: marketStale ? arr.map(() => null) : arr.map((s) => rawNum(s?.speed)),
    limitUpCount: arr.map((s) => rawNum(s?.limitUpCount)),
    upRatio: arr.map(upRatioOf),
  };

  const signal = Object.fromEntries(HEAT_DIMS.map((k) => [k, columnHasSignal(rawCols[k])]));
  const cols = Object.fromEntries(HEAT_DIMS.filter((k) => !HEAT_RAW_DIMS.includes(k)).map((k) => [
    k,
    HEAT_SIGNED_DIMS.includes(k) ? signedRankColumn(rawCols[k]) : rankColumn(rawCols[k]),
  ]));

  return arr.map((s, i) => {
    const parts = {};
    for (const k of HEAT_DIMS) {
      if (!signal[k]) { parts[k] = null; continue; }
      if (HEAT_RAW_DIMS.includes(k)) { parts[k] = rawCols[k][i]; continue; }
      parts[k] = HEAT_SIGNED_DIMS.includes(k)
        ? signedRankScore(cols[k], rawCols[k][i])
        : normRank(cols[k], rawCols[k][i]);
    }

    const weights = {};
    for (const k of HEAT_DIMS) weights[k] = num(w[k]);

    const wsum = HEAT_DIMS.reduce((acc, k) => acc + (parts[k] === null ? 0 : weights[k]), 0);
    const effective = {};
    let heat = null;
    if (wsum > 0) {
      let acc = 0;
      for (const k of HEAT_DIMS) {
        if (parts[k] === null) {
          effective[k] = null;
        } else {
          effective[k] = weights[k] / wsum;
          acc += effective[k] * parts[k];
        }
      }
      heat = Math.max(0, Math.min(1, acc));
    } else {
      for (const k of HEAT_DIMS) effective[k] = null;
    }

    return {
      heat,
      heatParts: parts,
      heatWeights: weights,
      heatEffective: effective,
      heatMissing: HEAT_DIMS.filter((k) => parts[k] === null),
    };
  });
}

module.exports = {
  SECTOR_STRENGTH_WEIGHTS,
  SECTOR_HEAT_WEIGHTS,
  HEAT_DIMS,
  HEAT_RAW_DIMS,
  HEAT_SIGNED_DIMS,
  rawNum,
  columnHasSignal,
  norm,
  rankColumn,
  signedRankColumn,
  normRank,
  signedRankScore,
  sectorStrength,
  sectorHeat,
};
