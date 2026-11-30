'use strict';

/**
 * 板块数据引擎 —— 端侧化第 ②a 阶段。
 *
 * 职责：
 *   1. 首次运行抓 A5 字典 + A4 成分股，落盘 userData（24h TTL，原子写）。
 *   2. 轮询 A1（行业/概念/地区行情）+ A2（资金流 + 27 榜），成分股级资金流用
 *      A4 成分股 ∩ 同花顺 B3 聚合（fundSource='ths-member-sum'，覆盖率 <90% 留 null）。
 *   3. 按 ranker.js 口径算 strength / heat，推给「板块」窗口。
 *
 * 缺失语义（硬约束）：
 *   · 任何拿不到的指标一律 null，界面渲染成「—」，绝不 0 兜底。
 *   · A2 只覆盖约 34 个板块，其余 mainNetInflow = null 且 fundMissing=true。
 *   · 成分股聚合覆盖率 <90% → 整份派生资金流置 null。
 *   · 缓存读/写失败不返回假空：明确报错并保留旧缓存。
 *
 * 并发：poll() 单飞；慢任务（成分股 B3 / B1 兜底）单独单飞，不阻塞行情轮询。
 */

const { marketPhase, marketStale } = require('./sector-clock');
const { mapTencentSectorRow, fetchTencentRank, fetchTencentBoardIndex } = require('./sector-sources');
const { sectorStrength, sectorHeat } = require('./sector-rank');
const { fetchThsSectorMembers } = require('./sector-ths');

const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_FUNDFLOW_MS = 60 * 60_000;
const FALLBACK_SECTOR_LIMIT = 20;
// 同花顺对本机 IP 的容忍度很低（实测约 40 次请求即 401），兜底必须自带总预算。
const FALLBACK_MAX_REQUESTS = 120;
const THS_BOARD_INDEX_URL = 'https://q.10jqka.com.cn/thshy/';

const TAB_TITLE = { industry: '行业', concept: '概念', style: '风格', area: '地区' };
const RANK_KINDS = [
  { kind: 'industry', t: '01' },
  { kind: 'concept', t: '02' },
  { kind: 'area', t: '03' },
];

function toMap(bySector, normCode) {
  const m = new Map();
  for (const s of bySector || []) {
    const codes = (s.codes || []).map((c) => ({
      code: normCode ? normCode(c.code) : c.code,
      name: c.name || '',
    }));
    m.set(s.sectorId, codes);
  }
  return m;
}

/**
 * @param {object} options
 * @param {string} options.cacheDir app.getPath('userData')
 */
function createSectorEngine(options = {}) {
  const {
    cacheDir,
    logger = () => {},
    now = () => Date.now(),
    fetchImpl,
    refreshIntervalMs = DEFAULT_REFRESH_MS,
    fundflowIntervalMs = DEFAULT_FUNDFLOW_MS,
    limiter,
    cache,
    client,
    directory,
    fundflow,
    onPoll,
    fallbackSectorLimit = FALLBACK_SECTOR_LIMIT,
    clock = marketStale,
  } = options;

  const state = {
    started: false,
    polling: false,
    membersRefreshing: false,
    fundRefreshing: false,
    boards: [],
    members: new Map(),
    membersAt: 0,
    membersSource: 'none', // 'a4' | 'ths-fallback' | 'none'
    ranks: new Map(), // kind -> {rows, at, error}
    a2: null,
    tabs: [],
    fund: { at: 0, count: 0, complete: false, from: 'none' },
    lastPollAt: 0,
    lastError: '',
    pollCount: 0,
    errors: {},
  };

  let timer = null;

  // ---------------------------------------------------------------------
  // 字典 + 成分股
  // ---------------------------------------------------------------------

  async function ensureDirectory({ force = false } = {}) {
    const r = await directory.ensureBoards({ force });
    if (r.ok) {
      state.boards = r.rows;
      return { ok: true, rows: r.rows, from: r.from };
    }
    state.errors.directory = r.code || 'A5_FAILED';
    state.lastError = r.error?.message || String(r.error);
    logger('warn', `板块字典不可用（${r.code}）：${r.error?.message || r.error}`);
    return r;
  }

  /**
   * 成分股：落盘 → A4（需 token）→ 同花顺 B1/B2 兜底。
   * 兜底只覆盖部分板块，且**不落盘**（避免把残缺数据写成「完整缓存」）。
   */
  async function ensureMembers({ force = false } = {}) {
    if (state.membersRefreshing) return { ok: false, code: 'BUSY' };
    state.membersRefreshing = true;
    try {
      const disk = force ? null : cache.readMembers();
      if (disk?.ok) {
        state.members = toMap(
          Object.entries(disk.rows).map(([sectorId, obj]) => ({
            sectorId,
            codes: Object.entries(obj || {}).map(([code, name]) => ({ code, name })),
          })),
          client?.normStockCode,
        );
        state.membersAt = disk.at;
        state.membersSource = 'a4';
        logger('debug', `成分股从缓存恢复：${state.members.size} 个板块（${(disk.bytes / 1024).toFixed(0)}KB）`);
        return { ok: true, from: 'disk', sectors: state.members.size };
      }
      const viaA4 = await directory.ensureMembers({ force, boardsRows: state.boards });
      if (viaA4.ok) {
        state.members = toMap(viaA4.bySector, client?.normStockCode);
        state.membersAt = viaA4.at;
        state.membersSource = 'a4';
        logger('info', `成分股已就绪（A4）：${viaA4.sectors} 个板块 / ${viaA4.rows} 行`);
        return { ok: true, from: 'a4', sectors: viaA4.sectors, rows: viaA4.rows };
      }
      const fb = await thsFallbackMembers();
      if (fb.ok && fb.sectors) {
        state.membersAt = now();
        state.membersSource = 'ths-fallback';
        logger('warn', `成分股走同花顺兜底：仅 ${fb.sectors} 个板块（token 不可用或 A4 失败）`);
        return { ok: true, from: 'ths-fallback', sectors: fb.sectors, partial: true };
      }
      state.errors.members = viaA4.code || 'MEMBERS_FAILED';
      logger('warn', `成分股 A4 不可用（${viaA4.code}）：${viaA4.error?.message || ''}`);
      return { ok: false, code: viaA4.code || 'MEMBERS_FAILED', error: viaA4.error };
    } finally {
      state.membersRefreshing = false;
    }
  }

  /** 同花顺兜底：抓 THS 行业板块索引 → 按名称匹配我们的字典 → 逐板块抓成分股。 */
  async function thsFallbackMembers() {
    try {
      const { text } = await client.thsFetchText(THS_BOARD_INDEX_URL, { minBytes: 400 });
      const map = new Map();
      const re = /\/thshy\/detail\/code\/(\w+)[^>]*>([^<]+)</gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const name = String(m[2] || '').trim();
        if (name) map.set(name, m[1]);
      }
      if (!map.size) throw new Error('同花顺行业索引解析出 0 个板块');
      const matched = [];
      for (const b of state.boards) {
        const code = map.get(b.name);
        if (code) matched.push({ sectorId: b.sectorId, name: b.name, thsCode: code, kind: b.kind });
      }
      logger('info', `同花顺兜底：索引 ${map.size} 个板块，按名称匹配到 ${matched.length} 个`);
      // 兜底是「部分覆盖」，必须自带请求预算：同花顺对本机 IP 约 40 次请求就 401，
      // 无脑全抓只会把 IP 打进限流，反而连 B3 一起废掉。
      const bySector = [];
      let rows = 0;
      let budget = FALLBACK_MAX_REQUESTS;
      for (const item of matched.slice(0, fallbackSectorLimit)) {
        if (budget <= 0) {
          logger('warn', `同花顺兜底请求预算 ${FALLBACK_MAX_REQUESTS} 用尽，停止（已抓 ${bySector.length} 个板块）`);
          break;
        }
        const r = await fetchThsSectorMembers(item.thsCode, {
          client, limiter, logger, maxPages: 6, maxRequests: Math.min(6, budget),
        });
        budget -= r.pages || 0;
        if (!r.codes.length) continue;
        bySector.push({ sectorId: item.sectorId, listCode: `ths:${item.thsCode}`, codes: r.codes });
        rows += r.codes.length;
      }
      if (bySector.length) state.members = toMap(bySector, client?.normStockCode);
      return { ok: bySector.length > 0, sectors: bySector.length, rows };
    } catch (e) {
      state.errors.membersFallback = e?.message || String(e);
      logger('warn', `同花顺兜底失败：${state.errors.membersFallback}`);
      return { ok: false, code: e?.code || 'THS_FALLBACK_FAILED', error: e };
    }
  }

  // ---------------------------------------------------------------------
  // 行情：A1 + A2
  // ---------------------------------------------------------------------

  function kindOf(bdCode, fallbackKind) {
    const b = state.boards.find((x) => x.sectorId === bdCode);
    if (b) return { kind: b.kind, level: b.level };
    return { kind: fallbackKind, level: fallbackKind === 'industry' ? 2 : 0 };
  }

  async function fetchRanks() {
    const fetched = new Map();
    const a1errors = [];
    for (const k of RANK_KINDS) {
      try {
        fetched.set(k.kind, await fetchTencentRank({ kind: k.kind, limiter, logger, fetchImpl }));
      } catch (e) {
        a1errors.push(`${k.kind}: ${e?.message || e}`);
        state.errors[`rank-${k.kind}`] = e?.message || String(e);
      }
    }
    let a2 = null;
    try {
      a2 = await fetchTencentBoardIndex({ limiter, logger, fetchImpl });
    } catch (e) {
      state.errors.a2 = e?.message || String(e);
      logger('warn', `A2 资金流失败（其它源照常）：${e?.message || e}`);
    }

    const groups = new Map();
    const push = (row, fallbackKind, at) => {
      const code = String(row.bd_code || '');
      if (!code) return;
      const { kind, level } = kindOf(code, fallbackKind);
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push({ row, kind, level, at });
    };
    for (const [kind, r] of fetched) {
      for (const row of r.rows) push(row, kind, r.at);
    }

    for (const [kind, list] of groups) {
      state.ranks.set(kind, { rows: list, at: list[0]?.at || 0, error: null });
      if (list.length) logger('debug', `A1 ${kind}：${list.length} 个板块`);
    }
    if (a1errors.length) logger('warn', `A1 部分源失败：${a1errors.join('；')}`);

    state.a2 = a2 ? { byCode: a2.byCode, lists: a2.lists, at: a2.at } : state.a2;
    if (!groups.size && a1errors.length) state.lastError = a1errors.join('；');
    return { groups: groups.size, a2: Boolean(a2) };
  }

  // ---------------------------------------------------------------------
  // 打分
  // ---------------------------------------------------------------------

  function fundSnapshotMap(rows) {
    if (!rows) return new Map();
    if (rows instanceof Map) return rows;
    return new Map(Object.entries(rows));
  }

  function rebuild() {
    const stale = clock(new Date(now()));
    const fund = fundflow.snapshot();
    const fundMap = fundSnapshotMap(fund.rows);
    const fundAt = fund.at || 0;
    const fundCount = fundMap.size || 0;
    const fundComplete = Boolean(fund.from !== 'none') && fundCount > 0;

    const tabs = [];
    for (const kind of ['industry', 'concept', 'style', 'area']) {
      const entry = state.ranks.get(kind);
      if (!entry || !entry.rows.length) continue;
      const updatedAt = entry.at || now();
      const a2 = state.a2;

      const rows = entry.rows.map(({ row, level }) => {
        const fundPatch = a2?.byCode?.get(String(row.bd_code || '')) || null;
        return mapTencentSectorRow(row, { kind, level, updatedAt, fund: fundPatch });
      });

      // 成分股级资金流（A4 ∩ B3），只补 A2 没给的
      let memberSumCount = 0;
      let missingFund = 0;
      for (const s of rows) {
        if (s.mainNetInflow == null && state.members.size && fundMap.size) {
          const members = state.members.get(s.sectorId);
          if (members?.length) {
            const agg = fundflow.aggregateSectorFunds({ sectorId: s.sectorId, codes: members }, fundMap);
            if (agg && agg.complete) {
              s.mainNetInflow = agg.mainNetInflow;
              s.mainNetInflowRatio = agg.mainNetInflowRatio;
              s.amount = s.amount ?? agg.amount;
              s.upCount = s.upCount ?? agg.upCount;
              s.downCount = s.downCount ?? agg.downCount;
              s.fundSource = 'ths-member-sum';
              memberSumCount += 1;
            }
          }
        }
        // 涨停数：A1/A2 都不给这一列，用本地 B3 快照 ∩ 成分股补。
        // 和线上口径一致（成分股 ∩ 当日涨停池），零额外请求；覆盖不足照旧留 null。
        if (fundMap.size && state.members.size) {
          const members = state.members.get(s.sectorId);
          if (members?.length) {
            s.limitUpCount = fundflow.countSectorLimitUps({ sectorId: s.sectorId, codes: members }, fundMap);
          }
        }
        if (s.mainNetInflow == null) {
          s.fundSource = null;
          s.fundMissing = true;
          missingFund += 1;
        } else {
          s.fundMissing = false;
        }
      }

      const ctx = {
        changePct: rows.map((r) => r.changePct),
        mainNetInflow: rows.map((r) => r.mainNetInflow),
        amount: rows.map((r) => r.amount),
        speed: rows.map((r) => r.speed),
      };
      for (const r of rows) r.strength = sectorStrength(r, ctx);

      const heats = sectorHeat(rows, { marketStale: stale });
      rows.forEach((r, i) => {
        const h = heats[i] || {};
        r.heat = h.heat;
        r.heatParts = h.heatParts || null;
        r.heatMissing = h.heatMissing || [];
      });

      rows.sort((a, b) => (b.strength ?? -1) - (a.strength ?? -1) || String(a.name).localeCompare(String(b.name), 'zh'));
      rows.forEach((r, i) => { r.rank = i + 1; });

      tabs.push({
        key: kind,
        title: TAB_TITLE[kind] || kind,
        at: updatedAt,
        count: rows.length,
        fundMissing: missingFund,
        memberSum: memberSumCount,
        a2: Boolean(a2),
        stale,
        rows,
      });
    }

    state.tabs = tabs;
    state.fund = { at: fundAt, count: fundCount, complete: fundComplete, from: fund.from };
    return { tabs, stale };
  }

  // ---------------------------------------------------------------------
  // 对外
  // ---------------------------------------------------------------------

  async function poll({ force = false } = {}) {
    if (state.polling) return { ok: false, code: 'BUSY', payload: payload() };
    state.polling = true;
    try {
      await ensureDirectory({ force });
      await fetchRanks();
      // 慢任务后台跑，不阻塞本轮出数
      maybeRefreshFund();
      maybeRefreshMembers({ force });
      rebuild();
      state.lastPollAt = now();
      state.pollCount += 1;
      const p = payload();
      try { onPoll?.(p); } catch (e) { logger('warn', `onPoll 回调失败：${e?.message || e}`); }
      return { ok: true, payload: p };
    } catch (e) {
      state.lastError = e?.message || String(e);
      logger('warn', `板块轮询失败：${state.lastError}`);
      return { ok: false, error: e, payload: payload() };
    } finally {
      state.polling = false;
    }
  }

  function maybeRefreshFund() {
    if (state.fundRefreshing) return;
    const stale = !state.fund.at || now() - state.fund.at > fundflowIntervalMs;
    if (!stale) return;
    state.fundRefreshing = true;
    Promise.resolve()
      .then(() => fundflow.fetchAll({}))
      .then(() => { rebuild(); try { onPoll?.(payload()); } catch { /* ignore */ } })
      .catch((e) => { state.errors.fundflow = e?.message || String(e); })
      .finally(() => { state.fundRefreshing = false; });
  }

  function maybeRefreshMembers({ force = false } = {}) {
    if (state.membersRefreshing) return;
    const stale = force || !state.members.size || !state.membersAt || now() - state.membersAt > cache.MEMBERS_TTL_MS;
    if (!stale) return;
    Promise.resolve()
      .then(() => ensureMembers({ force }))
      .then(() => { rebuild(); try { onPoll?.(payload()); } catch { /* ignore */ } })
      .catch((e) => { state.errors.members = e?.message || String(e); });
  }

  function payload(limit = 200) {
    const tabs = (state.tabs || []).map((t) => ({
      ...t,
      rows: limit > 0 ? t.rows.slice(0, limit) : t.rows,
    }));
    return {
      at: state.lastPollAt || now(),
      marketPhase: marketPhase(new Date(now())),
      marketStale: clock(new Date(now())),
      tokenOk: Boolean(directory.hasToken),
      tabs,
      fund: {
        at: state.fund.at,
        complete: state.fund.complete,
        source: state.fund.from,
        count: state.fund.count,
      },
      members: {
        at: state.membersAt,
        sectors: state.members.size,
        source: state.membersSource,
      },
      status: status(),
    };
  }

  async function list(opts = {}) {
    const { kind = 'industry', limit = 50, force = false } = opts;
    if (force) {
      const r = await poll({ force: true });
      return { ok: r.ok, tab: (state.tabs || []).find((t) => t.key === kind) || null, payload: r.payload };
    }
    const tab = (state.tabs || []).find((t) => t.key === kind);
    if (!tab) {
      return { ok: false, code: 'NO_TAB', error: new Error(`没有 ${kind} 榜`), payload: payload(limit) };
    }
    return { ok: true, tab: { ...tab, rows: tab.rows.slice(0, limit) }, payload: payload(limit) };
  }

  function status() {
    return {
      started: state.started,
      pollCount: state.pollCount,
      lastPollAt: state.lastPollAt,
      lastError: state.lastError,
      errors: state.errors,
      boards: { count: state.boards.length, path: cache.boardsPath },
      members: { sectors: state.members.size, at: state.membersAt, source: state.membersSource, path: cache.membersPath },
      ranks: Object.fromEntries([...state.ranks.entries()].map(([k, v]) => [k, { count: v.rows.length, at: v.at, error: v.error }])),
      fund: state.fund,
      directory: directory.status(),
      client: client?.status?.() || null,
      cache: cache.cacheInfo(),
      limiter: limiter?.stats?.() || null,
    };
  }

  function cacheInfo() {
    return cache.cacheInfo();
  }

  function start() {
    if (state.started) return;
    state.started = true;
    logger('info', '板块引擎已启动');
    poll().catch((e) => logger('warn', `板块引擎首刷失败：${e?.message || e}`));
    timer = setInterval(() => {
      poll().catch((e) => logger('warn', `板块引擎轮询失败：${e?.message || e}`));
    }, refreshIntervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    state.started = false;
    if (timer) clearInterval(timer);
    timer = null;
    logger('info', '板块引擎已停止');
  }

  return {
    start,
    stop,
    poll,
    list,
    payload,
    status,
    cacheInfo,
    ensureMembers,
    ensureDirectory,
    rebuild,
    state,
  };
}

module.exports = {
  createSectorEngine,
  DEFAULT_REFRESH_MS,
  DEFAULT_FUNDFLOW_MS,
  FALLBACK_SECTOR_LIMIT,
  FALLBACK_MAX_REQUESTS,
  THS_BOARD_INDEX_URL,
};
