'use strict';

/**
 * 热点池引擎 —— 接线层（不重写数据层）。
 *
 * 数据层（已提交，勿改）：
 *   hotpool-pool.js   getPool / buildPool / hotMetaMap / buildLadder
 *   hotpool-dates.js  poolTargetDate / needRefresh
 *   billboard.js      getBillboard
 *   sentiment.js      getSentiment
 *   market-hours.js   shouldFetchPool
 *
 * 照 src/main/feed.js + src/main/sector-engine.js 的既有模式：
 *   单飞（state.polling）/ 时段门控（shouldFetchPool）/ 数据层自己落盘缓存 /
 *   onPoll 把快照推给窗口。
 *
 * 推荐调用顺序（零额外请求）：
 *   getBillboard() → buildPool({ billboard }) → getSentiment({ pool })
 * getPool 内部就是 buildPool，所以这里把 billboard 结果透传给它。
 */

const { getBillboard } = require('./billboard');
const { getPool, hotMetaMap } = require('./hotpool-pool');
const { getSentiment } = require('./sentiment');
const { shouldFetchPool, POOL_PROBE_INTERVAL_MS } = require('./market-hours');
const { sameDay, poolTargetDate } = require('./hotpool-dates');

/** 轮询间隔：5 分钟（与 sector-engine 的 refreshIntervalMs 一致）。 */
const DEFAULT_REFRESH_MS = 5 * 60 * 1000;

function createHotpoolEngine(options = {}) {
  const cacheDir = options.cacheDir || null;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const refreshIntervalMs = Number.isFinite(options.refreshIntervalMs)
    ? options.refreshIntervalMs
    : DEFAULT_REFRESH_MS;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const onPoll = typeof options.onPoll === 'function' ? options.onPoll : () => {};

  const state = {
    polling: false,
    pool: null,
    poolResult: null,
    billboard: null,
    sentiment: null,
    lastError: null,
    startedAt: null,
    lastPollAt: null,
    pollCount: 0,
    timer: null,
  };

  function poolAgeMs() {
    const at = state.poolResult && state.poolResult.at;
    if (!at) return Infinity;
    const t = Date.parse(at);
    return Number.isFinite(t) ? Date.now() - t : Infinity;
  }

  /**
   * 时段门控不能只看 getPool 抛没抛异常：涨停池 / 行情报价发布延迟时，
   * getPool 会正常返回，但 qdate / limitUpDate 还停在上一交易日，
   * stale 仍是 false —— 收盘后 shouldFetchPool 就会彻底停掉重试。
   * 这里按数据日期本身判断「未对齐」，让盘后低频补刷继续跑。
   * 龙虎榜是 T+1，日期天然比今天早一天，不参与判据。
   */
  function poolNotAligned() {
    const pool = state.pool;
    if (!pool) return false;
    const target = poolTargetDate(now());
    return (
      !sameDay(pool.poolDate, target) ||
      !sameDay(pool.limitUpDate, target) ||
      !sameDay(pool.qdate, target)
    );
  }

  /**
   * 抓一轮。force=true 跳过时段门控（用户点刷新 / 窗口首次要数）。
   * 返回 { ok, code?, error?, payload }。
   */
  async function poll({ force = false } = {}) {
    if (state.polling) return { ok: false, code: 'BUSY', payload: payload() };

    if (!force) {
      const gate = shouldFetchPool(now(), {
        poolAgeMs: poolAgeMs(),
        stale: Boolean((state.poolResult && state.poolResult.stale) || poolNotAligned()),
        probeMs: POOL_PROBE_INTERVAL_MS,
      });
      if (!gate) return { ok: false, code: 'SKIPPED', payload: payload() };
    }

    state.polling = true;
    try {
      // 1) 龙虎榜：收盘后才发布，独立 TTL；拿到日期后交给池子做交叉标注。
      const billboard = await getBillboard({ cacheDir, logger });
      state.billboard = billboard;

      // 2) 热点池：getPool 内部 buildPool({ billboard })，零额外请求。
      const poolResult = await getPool({
        cacheDir,
        logger,
        billboard: billboard.ok
          ? { ok: true, date: billboard.billboardDate, rows: billboard.rows }
          : { ok: false, date: null, rows: [] },
      });
      state.poolResult = poolResult;
      state.pool = poolResult.pool || null;

      // 3) 情绪温度计：传 pool → 零请求，直接从池子取广度 / 涨停 / 炸板 / 最高板。
      let sentiment;
      if (state.pool) {
        sentiment = await getSentiment({ cacheDir, logger, pool: state.pool });
      } else {
        sentiment = {
          ok: false,
          report: null,
          fromCache: false,
          stale: false,
          errors: { sentiment: 'pool-unavailable' },
          at: new Date().toISOString(),
        };
      }
      state.sentiment = sentiment;

      state.lastError = null;
      state.lastPollAt = new Date().toISOString();
      state.pollCount += 1;
      const snap = payload();
      onPoll(snap);
      return { ok: true, payload: snap };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      state.lastError = message;
      logger('warn', `热点池刷新失败：${message}`);
      return { ok: false, code: 'ERROR', error: message, payload: payload() };
    } finally {
      state.polling = false;
    }
  }

  /** code → 榜单元信息（Map 不能直接过 IPC，转普通对象）。 */
  function metaObject() {
    const pool = state.pool;
    const out = {};
    if (!pool || !Array.isArray(pool.stocks)) return out;
    for (const [code, meta] of hotMetaMap(pool.stocks)) out[code] = meta;
    return out;
  }

  /** 合并快照：窗口一次拿全，不用再逐个 invoke。 */
  function payload() {
    const pool = state.pool;
    const pr = state.poolResult || {};
    const bb = state.billboard || null;
    const st = state.sentiment || null;
    return {
      ok: Boolean(pr.ok) && Boolean(pool),
      at: pr.at || state.lastPollAt || null,
      poolDate: pool ? pool.poolDate : null,
      limitUpDate: pool ? pool.limitUpDate : null,
      billboardDate: bb ? bb.billboardDate : null,
      qdate: pool ? pool.qdate : null,
      fromCache: Boolean(pr.fromCache),
      stale: Boolean((pr && pr.stale) || (bb && bb.stale) || (st && st.stale) || poolNotAligned()),
      degraded: Boolean(pool && pool.degraded),
      errors: (pr && pr.errors) || {},
      counts: pool ? pool.counts : null,
      breadth: pool ? pool.breadth : null,
      checks: pool ? pool.checks : null,
      sources: pool ? pool.sources : null,
      pool,
      ladder: pool ? pool.ladder : null,
      meta: metaObject(),
      billboard: bb,
      sentiment: st,
      status: status(),
    };
  }

  function status() {
    return {
      polling: state.polling,
      pollCount: state.pollCount,
      lastPollAt: state.lastPollAt,
      lastError: state.lastError,
      poolDate: state.pool ? state.pool.poolDate : null,
      hasPool: Boolean(state.pool),
      hasBillboard: Boolean(state.billboard),
      hasSentiment: Boolean(state.sentiment),
      refreshIntervalMs,
      startedAt: state.startedAt,
    };
  }

  /**
   * 取数。kind: 'pool' | 'billboard' | 'sentiment' | undefined（合并快照）。
   * 窗口首次打开时若还没有数据，由调用方传 force 触发一次。
   */
  function list(opts = {}) {
    const kind = opts.kind || 'hotpool';
    if (kind === 'billboard') {
      return { ok: true, kind, payload: state.billboard || null };
    }
    if (kind === 'sentiment') {
      return { ok: true, kind, payload: state.sentiment || null };
    }
    if (kind === 'pool') {
      return { ok: true, kind, payload: state.poolResult || null };
    }
    return { ok: true, kind: 'hotpool', payload: payload() };
  }

  function hasData() {
    return Boolean(state.pool || state.billboard || state.sentiment);
  }

  function isPolling() {
    return state.polling;
  }

  function start() {
    if (state.timer) return;
    state.startedAt = new Date().toISOString();
    // 首轮立即拉（失败不阻塞应用启动）；之后按 refreshIntervalMs 轮询。
    poll({ force: true }).catch(() => {});
    state.timer = setInterval(() => {
      poll({ force: false }).catch(() => {});
    }, refreshIntervalMs);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  function stop() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  return { poll, list, payload, status, start, stop, hasData, isPolling };
}

module.exports = { createHotpoolEngine, DEFAULT_REFRESH_MS };
