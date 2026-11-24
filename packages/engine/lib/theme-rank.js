'use strict';

/**
 * 题材排行数据层 —— 端侧化第 ⑤ 阶段（编排层，不碰窗口 / IPC）。
 *
 * 输入：
 *   · 静态题材表            src/main/theme-themes.js（38 个，逐字搬自 core/themes.js）
 *   · 板块共现扩池（纯函数） src/main/theme-expand.js
 *   · 池子落盘缓存          src/main/theme-cache.js（theme-pools.json，TTL 24h）
 *   · 板块成分股缓存        src/main/sector-cache.js（sector-members/boards.json，由 sector:refresh 维护）
 *   · 行情                  src/main/quotes.js（腾讯优先 + 新浪兜底）
 *   · 限速                  src/main/sector-net.js（qt.gtimg.cn ≤ 1 req/s）
 *
 * 输出（getThemeRanking）：
 *   { ok, at, fromCache, marketStale, closed, snapshot, phase, quoteDate, quoteAt, sort, limit,
 *     stats, skippedThemes, rows[], errors[] }
 *   每个 row：{ id, name, count, stockCount, pricedCount, displayedCount,
 *              avgPct, topAvgPct, boards[], expandSkipped, top[20],
 *              boardId, boardName, boardPct, boardConstituentCount, boardMatch,
 *              boardAnchor }   // 'name'（同名板块）| 'pool'（扩池 source）| 'none'
 *   board* 由注入的 boardPctOf / findBoardByName 决定：
 *     ① 题材名分段 / keys 在全量板块索引里同名命中（exact；或长度 ≥3 的强 affix）
 *        → boardMatch 'exact'/'affix'，boardAnchor 'name'，**优先**；
 *     ② 否则才退回扩池 source 里 coverage 最高的板块 → 'coverage' / 'pool'；
 *     ③ 都不中 → 'miss'，boardPct null。
 *   为什么把「名字命中」提到 coverage 前：扩池 minPurity=0.02 会滤掉 316 只的
 *   「商业航天」概念板块，只剩 9 只的「航天装备Ⅱ」行业板块；拿后者 +2.99%
 *   （单只电科蓝天 +5.81% 拉动）给整个题材排名，会把航天顶到第一，和用户看到的
 *   真实概念板块 +0.60% 对不上。锚定板块要回答「这个题材对应的板块涨了多少」，
 *   不是「扩池时碰巧共现最多的板块涨了多少」。
 *   没有注入时 boardPct 全为 null，排序自动退回 avgPct（探针口径不变）。
 *
 * 三条硬规则：
 *   1) 缺失一律 null：没有行情就是 null，**绝不写 0**，渲染成「—」。
 *   2) 失败不假空：板块缓存缺失/过期时返回 ok:false + needBoardsRefresh，
 *      让上层去跑 sector:refresh，而不是返回一个空池子。
 *   3) 行情拉不动不算假数据：所有代码都拿不到行情时 ok:false，
 *      rows 里 avgPct/top 全为 null/空，且 marketStale=true。
 */

const path = require('./storage').path;
const { THEMES, themeById } = require('./theme-themes');
const { computeBoardExtras, buildThemePools, marketOf, toBoardMap } = require('./theme-expand');
const themeCache = require('./theme-cache');
const sectorCache = require('./sector-cache');
const sectorNet = require('./sector-net');
const quotes = require('./quotes');
const { marketPhase } = require('./market-hours');

const TENCENT_URL = 'https://qt.gtimg.cn/q=';

const round4 = (x) => Math.round((Number(x) || 0) * 10000) / 10000;

/** 默认/别名归一：board 与 pct 是同一个比较器（对齐手机端 SORTS）。 */
const SORT_MODES = { board: 'board', pct: 'board', count: 'count' };

/** 板块自身涨幅降序（null 沉底）；同值再退回池均涨幅、报价只数、名称。 */
function byBoardPct(a, b) {
  return (b.boardPct ?? -Infinity) - (a.boardPct ?? -Infinity)
    || (b.avgPct ?? -Infinity) - (a.avgPct ?? -Infinity)
    || b.pricedCount - a.pricedCount
    || String(a.name).localeCompare(String(b.name));
}


/** 本地日期 YYYY-MM-DD（桌面端用户所在时区即 A 股时区）。 */
function ymd(t) {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 把 'YYYY-MM-DD HH:MM:SS' 解析成本地毫秒；解析不了返回 null。 */
function parseQuoteTime(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6] || 0),
  );
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** newsCounts 入参统一成 Map<themeId, number>（接受 Map / 普通对象 / [{id,count}]）。 */
function normalizeCounts(input) {
  const out = new Map();
  if (!input) return out;
  if (input instanceof Map) {
    for (const [k, v] of input) if (Number.isFinite(Number(v))) out.set(String(k), Number(v));
    return out;
  }
  if (Array.isArray(input)) {
    for (const r of input) {
      if (r && r.id != null && Number.isFinite(Number(r.count))) out.set(String(r.id), Number(r.count));
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) if (Number.isFinite(Number(v))) out.set(String(k), Number(v));
  }
  return out;
}

/**
 * @param {object} [options]
 *   cacheDir   缓存目录（默认 resolveThemeCacheDir：显式 > NR_CACHE_DIR > userData > null）
 *   logger     (level, msg) => void
 *   limiter    默认 createRateLimiter()（qt.gtimg.cn ≤ 1 req/s）
 *   quotesImpl 行情实现（探针注入用），默认 quotes.fetchQuotes
 *   ttlMs      池缓存 TTL，默认 24h
 *   batchSize  行情分批大小，默认 40（腾讯单批上限）
 *   timeoutMs  单批行情超时，默认 5000
 *   now        取当前时间的函数（测试注入）
 *   boardPctOf(boardId)            板块自身涨幅查询（百分数），返回 number|null
 *   findBoardByName(name)          按名称找板块，返回
 *                                  {boardId,boardName,match:'exact'|'affix',changePct,constituentCount}|null
 */
function createThemeRanker(options = {}) {
  const logger = options.logger || (() => {});
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : themeCache.THEME_POOL_TTL_MS;
  const batchSize = Number.isFinite(options.batchSize) && options.batchSize > 0 ? Math.floor(options.batchSize) : 40;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const cacheDir = themeCache.resolveThemeCacheDir(options.cacheDir);
  const poolFile = cacheDir ? path.join(cacheDir, themeCache.THEME_POOL_FILE) : null;
  const limiter = options.limiter || sectorNet.createRateLimiter();
  const fetchQuotes = options.quotesImpl || quotes.fetchQuotes;
  const boardPctOf = typeof options.boardPctOf === 'function' ? options.boardPctOf : null;
  const findBoardByName = typeof options.findBoardByName === 'function' ? options.findBoardByName : null;

  /** 取板块自身涨幅；任何异常/非有限数都当「拿不到」→ null（绝不退回 avgPct 冒充）。 */
  function pctOfBoard(boardId) {
    if (boardId == null || boardId === '' || !boardPctOf) return null;
    try {
      const v = Number(boardPctOf(boardId));
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * 用题材名分段（'/'、'·'）+ keys 去**全量板块索引**找同名板块。
   * exact + concept 最优；exact + industry 次之；长度 ≥3 的强 affix 再其次。
   * 短词（如「航天」）只做 exact，不做前后缀，避免把任意含该字的板块都当锚点。
   */
  function namedBoard(theme) {
    if (!findBoardByName) return null;
    const names = [];
    for (const seg of String((theme && theme.name) || '').split(/[／/·]/)) names.push(seg.trim());
    for (const key of (theme && theme.keys) || []) names.push(String(key).trim());
    let best = null;
    for (const key of names) {
      if (!key) continue;
      let hit = null;
      try { hit = findBoardByName(key); } catch { hit = null; }
      if (!hit || hit.boardId == null || hit.boardId === '') continue;
      const exact = hit.match === 'exact';
      const concept = String(hit.kind || '').toLowerCase() === 'concept';
      if (!exact && key.length < 3) continue;
      const score = (exact ? 100 : 40) + (concept ? 10 : 0) + Math.min(key.length, 8);
      if (!best || score > best.score) best = { hit, exact, score };
      if (exact && concept) break;
    }
    return best;
  }

  /**
   * 锚定一个题材对应的板块：
   *   ① 题材名 / keys 同名命中（exact / 强 affix）→ 用它；
   *   ② 否则 boards 里 coverage 最高的那个（没 boards 就跳过）；
   *   ③ 都不中 → miss，boardPct null。
   */
  function resolveBoard(theme, sources) {
    const named = namedBoard(theme);
    if (named) {
      const direct = Number(named.hit.changePct);
      return {
        boardId: named.hit.boardId,
        boardName: named.hit.boardName ?? null,
        boardPct: Number.isFinite(direct) ? direct : pctOfBoard(named.hit.boardId),
        boardConstituentCount: Number.isFinite(Number(named.hit.constituentCount))
          ? Number(named.hit.constituentCount)
          : null,
        boardMatch: named.exact ? 'exact' : 'affix',
        boardAnchor: 'name',
      };
    }
    if (Array.isArray(sources) && sources.length) {
      let best = null;
      for (const b of sources) {
        if (!b) continue;
        if (!best || (Number(b.coverage) || 0) > (Number(best.coverage) || 0)) best = b;
      }
      if (best) {
        return {
          boardId: best.boardId ?? null,
          boardName: best.boardName ?? null,
          boardPct: pctOfBoard(best.boardId),
          boardConstituentCount: Number.isFinite(Number(best.size)) ? Number(best.size) : null,
          boardMatch: 'coverage',
          boardAnchor: 'pool',
        };
      }
    }
    const key = String(theme && theme.name ? theme.name : '').split('·').pop().trim();
    if (key && findBoardByName) {
      let hit = null;
      try { hit = findBoardByName(key); } catch { hit = null; }
      if (hit && hit.boardId != null && hit.boardId !== '') {
        const match = hit.match === 'affix' ? 'affix' : 'exact';
        const direct = Number(hit.changePct);
        return {
          boardId: hit.boardId,
          boardName: hit.boardName ?? null,
          boardPct: Number.isFinite(direct) ? direct : pctOfBoard(hit.boardId),
          boardConstituentCount: Number.isFinite(Number(hit.constituentCount))
            ? Number(hit.constituentCount)
            : null,
          boardMatch: match,
          boardAnchor: 'name',
        };
      }
    }
    return {
      boardId: null,
      boardName: null,
      boardPct: null,
      boardConstituentCount: null,
      boardMatch: 'miss',
      boardAnchor: 'none',
    };
  }

  /** 读板块缓存（成分股 + 字典）。ttlMs=0 表示不看 TTL，只要能读出来就用。 */
  function readBoardInputs() {
    const sc = sectorCache.createSectorCache({ dir: cacheDir || process.cwd(), logger });
    const members = sc.readMembers({ ttlMs: 0 });
    if (!members.ok) {
      const code = members.code === 'CACHE_STALE' ? 'BOARDS_MEMBERS_STALE' : 'BOARDS_MEMBERS_MISSING';
      return {
        ok: false,
        code,
        error: members.error,
        at: members.at,
        needBoardsRefresh: true,
        cacheInfo: sc.cacheInfo(),
      };
    }
    const boards = sc.readBoards({ ttlMs: 0 });
    if (!boards.ok) {
      const code = boards.code === 'CACHE_STALE' ? 'BOARDS_DICT_STALE' : 'BOARDS_DICT_MISSING';
      return {
        ok: false,
        code,
        error: boards.error,
        at: boards.at,
        needBoardsRefresh: true,
        cacheInfo: sc.cacheInfo(),
      };
    }
    return {
      ok: true,
      members: members.rows,
      boards: toBoardMap(boards.rows),
      boardRows: boards.rows,
      membersAt: members.at,
      boardsAt: boards.at,
      membersBytes: members.bytes,
      boardsBytes: boards.bytes,
      cacheInfo: sc.cacheInfo(),
    };
  }

  /**
   * 拿到「题材 → 完整成分池」。优先读缓存；缓存过期 / 板块缓存换了 / force → 重算。
   * @returns {Promise<{ok:true, fromCache:boolean, at:number, ageMs:number, pools:Map, sources:Map, stats:object, skipped:Array, file:(string|null)}|
   *           {ok:false, code:string, error:Error, needBoardsRefresh:boolean}>}
   */
  async function ensurePool({ force = false } = {}) {
    const inputs = readBoardInputs();
    if (!inputs.ok) {
      logger('warn', `题材池拿不到板块数据：${inputs.code}（需要先跑 sector:refresh）`);
      return inputs;
    }

    const cached = themeCache.readThemePoolCache(poolFile, { ttlMs, now: now() });
    if (!force && cached.ok
      && Number(cached.payload.boardMembersAt) === Number(inputs.membersAt)
      && Number(cached.payload.boardsAt) === Number(inputs.boardsAt)) {
      logger('info', `题材池缓存命中：${cached.stats.pool} 只 / ${cached.stats.matched} 个题材（${Math.round(cached.ageMs / 60000)} 分钟前）`);
      return {
        ok: true,
        fromCache: true,
        at: cached.at,
        ageMs: cached.ageMs,
        pools: cached.pools,
        sources: cached.sources,
        stats: cached.stats,
        skipped: cached.skipped,
        file: poolFile,
        cacheInfo: inputs.cacheInfo,
      };
    }
    if (cached.ok && !force) {
      logger('info', `题材池缓存失效（板块数据已更新：members ${cached.payload.boardMembersAt}→${inputs.membersAt}，boards ${cached.payload.boardsAt}→${inputs.boardsAt}），重算`);
    } else if (!cached.ok && cached.code !== 'NO_CACHE_PATH' && cached.code !== 'CACHE_MISSING') {
      logger('warn', `题材池缓存不可用：${cached.code}（${cached.error && cached.error.message}），重算`);
    }

    const t0 = Date.now();
    const expanded = computeBoardExtras({ members: inputs.members, boards: inputs.boards });
    const built = buildThemePools({ themes: THEMES, extras: expanded.extras, sources: expanded.sources });
    const payload = themeCache.buildPoolPayload({
      stats: built.stats,
      pools: built.pools,
      sources: built.sources,
      skipped: built.skipped,
      boardMembersAt: inputs.membersAt,
      boardsAt: inputs.boardsAt,
      now: now(),
    });
    const written = poolFile ? themeCache.writeThemePoolCache(poolFile, payload) : { ok: false, skipped: true };
    if (written && written.ok) {
      logger('info', `题材池已重算并落盘：${built.stats.pool} 只 / ${built.stats.matched} 个题材 / ${written.bytes}B，用时 ${Date.now() - t0}ms`);
    } else if (poolFile) {
      logger('warn', `题材池重算完成但落盘失败：${written && written.error && written.error.message}`);
    }

    return {
      ok: true,
      fromCache: false,
      at: payload.at,
      ageMs: 0,
      pools: built.pools,
      sources: built.sources,
      stats: built.stats,
      skipped: built.skipped,
      file: poolFile,
      cacheInfo: inputs.cacheInfo,
      computeMs: Date.now() - t0,
      writeBytes: written && written.ok ? written.bytes : null,
    };
  }

  /** 单个题材的成分池（含来源板块），给详情面板用。 */
  async function getThemePool(id, opts = {}) {
    const state = await ensurePool({ force: opts.force === true });
    if (!state.ok) return state;
    const t = themeById(id);
    if (!t) return { ok: false, code: 'THEME_NOT_FOUND', error: new Error(`没有题材 ${id}`) };
    const sources = state.sources.get(id) || [];
    return {
      ok: true,
      id,
      name: t.name,
      expandSkipped: sources.length === 0,
      stockCount: (state.pools.get(id) || []).length,
      boards: sources,
      pool: state.pools.get(id) || [],
      at: state.at,
      fromCache: state.fromCache,
    };
  }

  /**
   * 拉行情并排行。
   *
   * @param {object} [opts]
   *   sort        'board'（默认，按锚定板块自身涨幅 boardPct 降序）| 'pct'（同 board，别名）
 *               | 'count'（按 count 降序）
   *   limit       最多返回多少行（默认全部 38）
   *   themeIds    只排行指定题材（探针小样本用）
   *   newsCounts  快讯命中数 Map/对象/数组；不给则 count = stockCount
   *   includePool 是否在行内带完整成分池（默认 false，池子大，详情走 getThemePool）
   *   force       强制重算池子
   *   onProgress  ({batches, done, codes}) => void
   */
  async function getThemeRanking(opts = {}) {
    const t0 = Date.now();
    const sort = SORT_MODES[opts.sort] || 'board';
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : THEMES.length;
    const includePool = opts.includePool === true;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const newsCounts = normalizeCounts(opts.newsCounts);
    const wanted = Array.isArray(opts.themeIds)
      ? [...new Set(opts.themeIds.map(String))].filter((id) => themeById(id))
      : null;
    const themes = wanted ? THEMES.filter((t) => wanted.includes(t.id)) : THEMES;

    const state = await ensurePool({ force: opts.force === true });
    const phase = marketPhase(now());
    if (!state.ok) {
      return {
        ok: false,
        code: state.code,
        error: state.error && state.error.message ? state.error.message : String(state.error),
        needBoardsRefresh: !!state.needBoardsRefresh,
        cacheInfo: state.cacheInfo || null,
        at: null,
        fromCache: false,
        sort,
        limit,
        marketStale: true,
        closed: true,
        snapshot: true,
        phase,
        quoteDate: null,
        quoteAt: null,
        quoteAgeMs: null,
        stats: null,
        skippedThemes: [],
        rows: [],
        errors: [state.error && state.error.message ? state.error.message : String(state.error)],
        elapsedMs: Date.now() - t0,
      };
    }

    // 1) 收集要拉行情的代码（同一只票跨题材共享一次行情）。
    const meta = new Map(); // code -> { name, market }
    const skippedCodes = [];
    for (const t of themes) {
      for (const s of state.pools.get(t.id) || []) {
        if (meta.has(s.code)) continue;
        const market = marketOf(s.code);
        if (!market) {
          skippedCodes.push(s.code);
          continue;
        }
        meta.set(s.code, { name: s.name, market });
      }
    }
    const codes = [...meta.keys()];

    // 2) 分批拉行情：每批 ≤ 40，批前过限速桶（qt.gtimg.cn ≤ 1 req/s）。
    const byKey = new Map();
    const errors = [];
    const batches = Math.ceil(codes.length / batchSize);
    for (let i = 0; i < codes.length; i += batchSize) {
      const slice = codes.slice(i, i + batchSize);
      const entries = slice.map((code) => ({ key: code, code, market: meta.get(code).market, type: '股', name: meta.get(code).name }));
      try {
        await limiter.acquire(TENCENT_URL);
        const r = await fetchQuotes(entries, { timeoutMs });
        for (const q of r.quotes || []) if (q && q.key) byKey.set(q.key, q);
        if (r.error) errors.push(r.error);
        for (const e of r.errors || []) if (e && !errors.includes(e)) errors.push(e);
      } catch (e) {
        // fetchQuotes 内部已经尽量兜住了；这里再兜一层，绝不把异常抛给渲染层。
        const msg = `行情批次 ${i / batchSize + 1}/${batches} 异常：${e && e.message ? e.message : e}`;
        logger('warn', msg);
        errors.push(msg);
      }
      if (onProgress) onProgress({ batches, done: Math.min(i + batchSize, codes.length), codes: codes.length, quotes: byKey.size });
    }

    // 3) 行情新鲜度：取所有报价里最大的时间，判它是不是今天。
    let quoteAt = null;
    for (const q of byKey.values()) {
      const t = q && q.time ? String(q.time) : '';
      if (t && (!quoteAt || t > quoteAt)) quoteAt = t;
    }
    const quoteDate = quoteAt ? quoteAt.slice(0, 10) : null;
    const today = ymd(now());
    const marketStale = quoteDate == null || quoteDate !== today;
    // 现在是不是「已收市」：用来决定面板要不要挂「休市快照」角标。
    // 与 marketStale 分开 —— marketStale 说的是「数据不是今天的」，
    // closed 说的是「现在不在交易时段」，两者可以同时为真，也可以各为真。
    const closed = phase !== 'auction' && phase !== 'open';
    // 给渲染层一个合并开关：任一为真都该显示快照角标（但不是白屏，数值照给）。
    const snapshot = marketStale || closed;
    const quoteMs = parseQuoteTime(quoteAt);
    const quoteAgeMs = quoteMs == null ? null : Math.max(0, now() - quoteMs);
    const missingCodes = codes.filter((c) => !byKey.has(c));

    // 4) 逐题材算指标。
    const rows = themes.map((t) => {
      const pool = state.pools.get(t.id) || [];
      const stocks = pool.map((s) => {
        const q = byKey.get(s.code) || null;
        const changePct = q && Number.isFinite(Number(q.changePct)) ? Number(q.changePct) : null;
        const price = q && Number.isFinite(Number(q.price)) ? Number(q.price) : null;
        return {
          name: s.name,
          code: s.code,
          origin: s.origin,
          boardName: s.boardName || null,
          changePct,
          price,
          change: q && Number.isFinite(Number(q.change)) ? Number(q.change) : null,
          prevClose: q && Number.isFinite(Number(q.prevClose)) ? Number(q.prevClose) : null,
          open: q && Number.isFinite(Number(q.open)) ? Number(q.open) : null,
          high: q && Number.isFinite(Number(q.high)) ? Number(q.high) : null,
          low: q && Number.isFinite(Number(q.low)) ? Number(q.low) : null,
          volume: q && Number.isFinite(Number(q.volume)) ? Number(q.volume) : null,
          amount: q && Number.isFinite(Number(q.amount)) ? Number(q.amount) : null,
          time: q && q.time ? String(q.time) : null,
          source: q && q.source ? String(q.source) : null,
          market: q && q.market ? String(q.market) : null,
        };
      });
      // avgPct = 全池（有行情的子集）等权均值 —— 「这个题材整体涨了多少」。
      const priced = stocks.filter((s) => s.changePct != null);
      // top 仍然只取按涨幅排序的前 20 只（前端一行展示上限）。
      const top = stocks
        .filter((s) => s.price != null)
        .sort((a, b) => (b.changePct ?? -999) - (a.changePct ?? -999))
        .slice(0, 20);
      const topPriced = top.filter((s) => s.changePct != null);
      const avgPct = priced.length ? round4(priced.reduce((n, s) => n + s.changePct, 0) / priced.length) : null;
      const topAvgPct = topPriced.length ? round4(topPriced.reduce((n, s) => n + s.changePct, 0) / topPriced.length) : null;
      const sources = state.sources.get(t.id) || [];
      const board = resolveBoard(t, sources);
      const row = {
        id: t.id,
        name: t.name,
        // count 的语义：有快讯命中数就用它（「被提到 N 次」），没有就退回池子只数。
        count: newsCounts.has(t.id) ? newsCounts.get(t.id) : pool.length,
        stockCount: pool.length,
        pricedCount: priced.length,
        displayedCount: top.length,
        // 「共 N 只 · 已报价 M 只」：stockCount 是全池，pricedCount 是有行情的子集。
        avgPct,
        topAvgPct,
        boards: sources.map((b) => ({ ...b })),
        expandSkipped: sources.length === 0,
        // 锚定板块自身涨幅（百分数）。拿不到就是 null，绝不拿 avgPct 冒充。
        boardId: board.boardId,
        boardName: board.boardName,
        boardPct: board.boardPct,
        boardConstituentCount: board.boardConstituentCount,
        boardMatch: board.boardMatch,
        boardAnchor: board.boardAnchor,
        top,
      };
      if (includePool) row.pool = stocks;
      return row;
    });

    // 5) 排序：默认 board（板块自身涨幅降序，null 沉底；无注入时退回 avgPct）；
    //    count 按条数/池子只数。pct 是 board 的别名，比较器完全相同。
    if (sort === 'count') {
      rows.sort((a, b) => b.count - a.count
        || (b.avgPct ?? -Infinity) - (a.avgPct ?? -Infinity)
        || String(a.name).localeCompare(String(b.name)));
    } else {
      rows.sort(byBoardPct);
    }
    const limited = limit > 0 ? rows.slice(0, limit) : rows;

    // 6) 没有任何行情：ok:false，但 rows 照样给（全 null），让面板能显示「—」而不是白屏。
    const ok = byKey.size > 0;
    if (!ok) {
      logger('warn', `题材排行拿不到任何行情（${codes.length} 只 / ${batches} 批）：${errors.join('；') || '未知原因'}`);
    }

    // 锚定情况统计：给 UI/探针一个「多少行锚到板块」的口径。
    let boardAnchored = 0;
    let boardMiss = 0;
    let boardPctNull = 0;
    for (const r of rows) {
      if (r.boardMatch === 'miss') boardMiss += 1;
      else boardAnchored += 1;
      if (r.boardPct == null) boardPctNull += 1;
    }

    return {
      ok,
      code: ok ? null : 'QUOTES_UNAVAILABLE',
      at: state.at,
      fromCache: state.fromCache,
      sort,
      limit,
      marketStale,
      closed,
      snapshot,
      phase,
      quoteDate,
      quoteAt,
      quoteAgeMs,
      stats: {
        ...state.stats,
        rankedThemes: rows.length,
        requestedCodes: codes.length,
        pricedCodes: byKey.size,
        missingCodes: missingCodes.length,
        skippedCodes: skippedCodes.length,
        batches,
        boardAnchored,
        boardMiss,
        boardPctNull,
      },
      missingCodes,
      skippedThemes: state.skipped,
      rows: limited,
      errors,
      elapsedMs: Date.now() - t0,
    };
  }

  /** 排查用：池缓存文件状态 + 板块缓存状态。 */
  function cacheStatus() {
    return {
      cacheDir,
      poolFile,
      ttlMs,
      poolCache: themeCache.themePoolCacheInfo(poolFile),
      sectorCache: sectorCache.createSectorCache({ dir: cacheDir || process.cwd(), logger }).cacheInfo(),
    };
  }

  return {
    cacheDir,
    poolFile,
    ttlMs,
    ensurePool,
    getThemePool,
    getThemeRanking,
    cacheStatus,
  };
}

module.exports = {
  createThemeRanker,
  ymd,
  parseQuoteTime,
  normalizeCounts,
  round4,
};
