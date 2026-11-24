'use strict';

/**
 * 端侧快讯引擎 —— 桌面版自己的「快讯数据层」。
 *
 * 职责：定时并发拉取 5 个公开快讯源 → 跨源去重 → 内存环形缓冲 → 落盘缓存 →
 *       通过 IPC 把快照推给渲染层。**不连任何自建服务器**，全部直连公开源。
 *
 * 抓取与去重判据逐条移植自 _nr-core-ref/core/{sources,radar,http-utils}.js，
 * 见 feed-sources.js / feed-dedup.js / http-utils.js 的文件头注释。
 *
 * 与线上 radar.js 的差异（刻意）：
 *  · 不含行情 / 题材 / 热点池：桌面版已经有独立的行情链路（main/quotes.js），
 *    快讯只负责「新闻」，不把 themes.js 那套 5 万字节的题材库搬过来。
 *  · 新增落盘缓存：线上是常驻进程、内存即全部；桌面版会被关掉，
 *    冷启动时要有东西可显示，否则每次开窗口都是一片空白。
 *  · 去重窗口锚在条目自身时间上（线上 2026-11-16 修的那个 bug，见 feed-dedup.js）。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;

const { SOURCES, fetchAllSources } = require('./feed-sources');
const { createUpstreamGuard } = require('./http-utils');
const dedup = require('./feed-dedup');

const CACHE_VERSION = 1;
/** 轮询间隔：60s。5 个源都是 7x24，60s 足够跟上一条快讯，也不会把上游打限流。 */
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_MAX_ITEMS = 800;
/** 缓存保留 3 天：再老的快讯既没信息量，也会让缓存文件无谓膨胀。 */
const DEFAULT_RETENTION_MS = 3 * 24 * 3600_000;
/** 缓存「还算新鲜」的时长，与轮询间隔一致：过期就让下一次 list 顺手触发一轮。 */
const DEFAULT_CACHE_TTL_MS = 60_000;
/** 跨进程记住「已见过」的 id 上限。只用于判断未读，绝不参与缓存去重。 */
const KNOWN_CAP = 4000;
/**
 * 单轮抓取的总预算。一轮里 5 个源是并发的，但每个都可能吃满 timeout。
 * 超预算的源直接跳过，下一轮再来（而不是无限等）。
 */
const POLL_FETCH_BUDGET_MS = 20_000;

/** 只持久化这些字段：ntBigrams 是 Set，落盘再读回来要重算。 */
function serializableItem(it) {
  return {
    id: it.id,
    source: it.source,
    sourceName: it.sourceName,
    time: it.time,
    title: it.title,
    content: it.content,
    important: !!it.important,
    url: it.url || '',
    ts: it.ts || 0,
    nt: it.nt || '',
    dupCount: it.dupCount || 1,
    alsoOn: Array.isArray(it.alsoOn) ? it.alsoOn : [],
    firstSeenAt: it.firstSeenAt || 0,
  };
}

/** 给前端的源状态：detail 是技术细节，只进日志，不跟着出去。 */
function publicSource(s) {
  return {
    id: s.id,
    name: s.name,
    ok: s.ok,
    ms: s.ms,
    count: s.count,
    error: s.error || '',
    skipped: s.skipped === true,
    at: s.at || 0,
  };
}

/**
 * @param {object} options
 * @param {string} [options.cacheDir] 缓存目录；null = 不落盘（探针用）
 * @param {string} [options.cacheFile]
 * @param {number} [options.intervalMs]
 * @param {number} [options.maxItems]
 * @param {number} [options.retentionMs]
 * @param {number} [options.cacheTtlMs]
 * @param {(level:string, message:string)=>void} [options.logger]
 * @param {(result:object)=>void} [options.onPoll] 每轮结束回调（主进程用它推给已打开的快讯窗口）
 * @param {()=>number} [options.now]
 */
function createFeed(options = {}) {
  const {
    cacheDir = null,
    cacheFile = 'feed-cache.json',
    intervalMs = DEFAULT_INTERVAL_MS,
    maxItems = DEFAULT_MAX_ITEMS,
    retentionMs = DEFAULT_RETENTION_MS,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    logger = () => {},
    onPoll = null,
    now = () => Date.now(),
  } = options;

  const guard = createUpstreamGuard();

  const state = {
    items: [], // 新→旧
    ids: new Set(), // 本次进程已进缓存的 id（缓存去重用）
    idQueue: [],
    known: new Set(), // 跨进程「已见过」的 id，只决定还算不算新消息
    knownQueue: [],
    sources: SOURCES.map((s) => ({ id: s.id, name: s.name, ok: null, ms: 0, count: 0, error: '', detail: '', skipped: false, at: 0 })),
    lastPollAt: 0,
    lastPollMs: 0,
    pollCount: 0,
    failStreak: 0,
    totalSeen: 0,
    dupes: 0,
    startedAt: now(),
    lastPollResult: null,
  };

  let timer = null;
  let polling = false;
  let cache = { path: cacheDir ? path.join(cacheDir, cacheFile) : null, exists: false, at: 0, ageMs: null, items: 0, bytes: 0, loaded: false };

  function cachePath() {
    return cache && cache.path ? cache.path : null;
  }

  function rememberSeen(id) {
    if (!id || state.known.has(id)) return;
    state.known.add(id);
    state.knownQueue.push(id);
    while (state.knownQueue.length > KNOWN_CAP) state.known.delete(state.knownQueue.shift());
  }

  function pushItem(item) {
    state.items.unshift(item);
    state.ids.add(item.id);
    state.idQueue.push(item.id);
    state.totalSeen += 1;
    while (state.idQueue.length > maxItems * 3) state.ids.delete(state.idQueue.shift());
    if (state.items.length > maxItems) state.items.length = maxItems;
  }

  /**
   * 在已入库的快讯里找同一条新闻的另一个源的版本。
   *
   * 注意传入的 at 必须是**这条快讯自己的时间**，不是本轮 tick 的时刻 ——
   * 时间窗是「两条新闻相隔多久」，用 t0 会让窗口随轮询时刻漂移（线上修过的 bug）。
   */
  function findDuplicate(nt, at) {
    if (!nt) return null;
    const probe = { nt, ntBigrams: dedup.newsBigrams(nt), ts: at };
    let n = 0;
    for (const it of state.items) {
      if (n++ > dedup.DEDUP_SCAN_CAP) break;
      if (!it.nt) continue;
      if (dedup.isSameNewsEvent(probe, it)) return it;
    }
    return null;
  }

  // ---------------------------------------------------------------- 缓存
  function loadCache() {
    const file = cachePath();
    if (!file) return 0;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') logger('warn', `快讯缓存读取失败：${err && err.message}`);
      return 0;
    }
    try {
      const data = JSON.parse(raw);
      if (!data || data.version !== CACHE_VERSION || !Array.isArray(data.items)) {
        logger('warn', '快讯缓存结构不符合预期，已忽略');
        return 0;
      }
      const cutoff = now() - retentionMs;
      let restored = 0;
      for (const it of data.items) {
        if (!it || !it.id) continue;
        const ts = Number(it.ts) || dedup.parseLocalTime(it.time) || 0;
        if (ts && ts < cutoff) continue; // 超过保留期：直接丢，不拿来冒充「最新」
        const nt = it.nt || dedup.newsNormalizedText(it.title || it.content);
        const item = { ...it, ts, nt, ntBigrams: dedup.newsBigrams(nt) };
        state.items.push(item);
        state.ids.add(item.id);
        restored += 1;
      }
      for (const id of Array.isArray(data.known) ? data.known : []) rememberSeen(id);
      state.items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      if (state.items.length > maxItems) state.items.length = maxItems;
      cache = {
        path: file,
        exists: true,
        at: Number(data.at) || 0,
        ageMs: now() - (Number(data.at) || now()),
        items: restored,
        bytes: require('./storage').byteLength(raw),
        loaded: true,
      };
      logger('info', `快讯缓存已恢复 ${restored} 条（${file}）`);
      return restored;
    } catch (err) {
      logger('warn', `快讯缓存解析失败：${err && err.message}`);
      return 0;
    }
  }

  /** 原子写：tmp + rename，避免写一半被杀掉留下坏 JSON。 */
  function saveCache() {
    const file = cachePath();
    if (!file) return null;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const body = JSON.stringify({
        version: CACHE_VERSION,
        at: now(),
        items: state.items.map(serializableItem),
        known: [...state.knownQueue].slice(-KNOWN_CAP),
      });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, file);
      cache = {
        path: file,
        exists: true,
        at: now(),
        ageMs: 0,
        items: state.items.length,
        bytes: require('./storage').byteLength(body),
        loaded: true,
      };
      return cache;
    } catch (err) {
      logger('warn', `快讯缓存写入失败：${err && err.message}`);
      return null;
    }
  }

  function cacheInfo() {
    return {
      path: cache.path,
      exists: cache.exists,
      at: cache.at,
      ageMs: cache.at ? now() - cache.at : null,
      items: cache.items,
      bytes: cache.bytes,
      loaded: cache.loaded,
    };
  }

  // ---------------------------------------------------------------- 轮询
  /**
   * 并发保护：同一时刻只允许一轮抓取。
   * 必须在 finally 里复位 —— 否则第一轮抓完 polling 永远是 true，
   * 定时 tick 和 ensureFresh() 都会在上面的 guard 直接返回，快讯永久停更。
   * 抓取抛异常时同样要复位，让下一轮有机会重试。
   */
  async function poll() {
    if (polling) return state.lastPollResult;
    polling = true;
    try {
      return await performPoll();
    } finally {
      polling = false;
    }
  }

  async function performPoll() {
    const t0 = now();
    const deadline = t0 + POLL_FETCH_BUDGET_MS;
    const results = await fetchAllSources({ deadline, guard });

    const statusById = new Map();
    let fresh = 0;
    let newCount = 0;
    let rawTotal = 0;
    let dupesThisRound = 0;
    for (const r of results) {
      statusById.set(r.id, r);
      rawTotal += r.items.length;
      for (const raw of r.items) {
        if (state.ids.has(raw.id)) continue;
        const nt = dedup.newsNormalizedText(raw.title || raw.content);
        // 这条快讯自己的时间。去重窗口必须用它，而不是本轮 tick 的 t0。
        const ts = dedup.parseLocalTime(raw.time) || t0;
        const dup = findDuplicate(nt, ts);
        if (dup) {
          dup.dupCount = (dup.dupCount || 1) + 1;
          if (raw.sourceName && !dup.alsoOn.includes(raw.sourceName)) dup.alsoOn.push(raw.sourceName);
          // 被合并的副本里只要有一个源标了重要，保留项就该是重要。
          if (raw.important === true && dup.important !== true) dup.important = true;
          state.dupes += 1;
          dupesThisRound += 1;
          rememberSeen(raw.id);
          continue;
        }
        const isNew = !state.known.has(raw.id);
        if (isNew) newCount += 1;
        rememberSeen(raw.id);
        pushItem({
          ...raw,
          ts,
          nt,
          ntBigrams: dedup.newsBigrams(nt),
          dupCount: 1,
          alsoOn: [raw.sourceName].filter(Boolean),
          firstSeenAt: isNew ? t0 : 0,
        });
        fresh += 1;
      }
    }

    // 5 个源返回顺序不一致（有的新→旧，有的旧→新），统一按时间倒序。
    state.items.sort((a, b) => (b.ts || 0) - (a.ts || 0));

    state.sources = state.sources.map((s) => {
      const r = statusById.get(s.id);
      if (!r) return s;
      return {
        id: r.id,
        name: r.name,
        ok: r.ok,
        ms: r.ms,
        count: r.items.length,
        error: r.error || '',
        detail: r.detail || '',
        skipped: r.skipped === true,
        at: t0,
      };
    });

    for (const s of state.sources) {
      if (s.ok || s.skipped) continue;
      logger('warn', `快讯源 ${s.name} 失败：${s.error || '未知原因'}${s.detail ? `（${s.detail}）` : ''}`);
    }

    const okCount = state.sources.filter((s) => s.ok).length;
    const realFails = state.sources.filter((s) => !s.ok && !s.skipped).length;
    const skippedCount = state.sources.filter((s) => s.skipped).length;
    if (skippedCount) {
      logger('warn', `本轮有 ${skippedCount} 个源因预算/冷却被跳过：${state.sources.filter((s) => s.skipped).map((s) => s.name).join('、')}`);
    }
    state.failStreak = realFails === state.sources.length && realFails > 0 ? state.failStreak + 1 : 0;
    state.lastPollAt = t0;
    state.lastPollMs = now() - t0;
    state.pollCount += 1;

    saveCache();

    logger(
      'debug',
      `poll#${state.pollCount} 原始 ${rawTotal} 条 → 新增 ${fresh} 条（其中新消息 ${newCount}），合并 ${dupesThisRound} 条；源 ${okCount}/${state.sources.length} 正常（另跳过 ${skippedCount} 个），耗时 ${state.lastPollMs}ms`,
    );
    state.lastPollResult = {
      rawTotal,
      fresh,
      newCount,
      dupes: dupesThisRound,
      okCount,
      skippedCount,
      total: state.sources.length,
      ms: state.lastPollMs,
    };
    if (typeof onPoll === 'function') {
      try {
        onPoll(state.lastPollResult);
      } catch (err) {
        logger('warn', `onPoll 回调异常：${(err && err.message) || err}`);
      }
    }
    return state.lastPollResult;
  }

  // ---------------------------------------------------------------- 对外
  function snapshot(limit = 200) {
    const out = [];
    for (const it of state.items) {
      if (out.length >= limit) break;
      out.push({
        id: it.id,
        time: it.time || '',
        ts: it.ts || 0,
        source: it.source,
        sourceName: it.sourceName,
        title: it.title || '',
        content: it.content || '',
        important: !!it.important,
        url: it.url || '',
        dupCount: it.dupCount || 1,
        alsoOn: Array.isArray(it.alsoOn) ? it.alsoOn : [],
        firstSeenAt: it.firstSeenAt || 0,
      });
    }
    return out;
  }

  function status() {
    return {
      startedAt: state.startedAt,
      now: now(),
      intervalMs,
      maxItems,
      retentionMs,
      pollCount: state.pollCount,
      dupes: state.dupes,
      totalSeen: state.totalSeen,
      itemCount: state.items.length,
      lastPollAt: state.lastPollAt,
      lastPollMs: state.lastPollMs,
      failStreak: state.failStreak,
      okCount: state.sources.filter((s) => s.ok).length,
      skippedCount: state.sources.filter((s) => s.skipped).length,
      sourceCount: state.sources.length,
      degraded: state.sources.some((s) => !s.ok || s.skipped),
      sources: state.sources.map(publicSource),
      upstream: guard.snapshot(now()),
      cache: cacheInfo(),
      lastPollResult: state.lastPollResult,
    };
  }

  function payload(limit = 200) {
    return {
      items: snapshot(limit),
      sources: state.sources.map(publicSource),
      status: status(),
      at: new Date(now()).toISOString(),
    };
  }

  function ensureFresh({ force = false } = {}) {
    const at = now();
    // cacheTtlMs 才是「缓存还算新鲜」的判据；intervalMs 只决定定时轮询的节奏。
    const stale = force || !state.lastPollAt || at - state.lastPollAt >= cacheTtlMs;
    if (stale && !polling) {
      poll().catch((e) => logger('warn', `快讯轮询异常：${(e && e.message) || e}`));
    }
  }

  function list(opts = {}) {
    ensureFresh({ force: opts.force === true });
    return payload(Number.isFinite(opts.limit) ? opts.limit : 200);
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      poll().catch((e) => logger('warn', `快讯轮询异常：${(e && e.message) || e}`));
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    poll().catch((e) => logger('warn', `快讯轮询异常：${(e && e.message) || e}`));
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  loadCache();

  return {
    state,
    poll,
    list,
    snapshot,
    status,
    payload,
    start,
    stop,
    save: saveCache,
    cacheInfo,
    findDuplicate,
    // 去重判据导出，便于自测与排查。
    parseLocalTime: dedup.parseLocalTime,
    isSameNewsEvent: dedup.isSameNewsEvent,
    newsNormalizedText: dedup.newsNormalizedText,
  };
}

module.exports = {
  CACHE_VERSION,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_ITEMS,
  DEFAULT_RETENTION_MS,
  DEFAULT_CACHE_TTL_MS,
  POLL_FETCH_BUDGET_MS,
  createFeed,
};
