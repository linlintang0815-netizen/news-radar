'use strict';

/**
 * 腾讯板块数据源 A1/A2/A3 + 板块字典/成分股 A5/A4 —— 端侧化第 ②a 阶段。
 *
 * 从线上 core/sectors/tencent-board.js 与 tencent-members.js 移植（CommonJS 化），
 * 落盘改用 src/main/sector-cache.js（app.getPath('userData')）。
 *
 * 端点（均实测 2026-11-23）：
 *   A1 https://proxy.finance.qq.com/ifzqgtimg/appstock/app/mktHs/rank?l=1000&p=1&t={01|02|03}/averatio
 *      t=01 申万行业 · t=02 概念（混风格）· t=03 地区。尾部 /averatio 是唯一合法取值。
 *      行：bd_code bd_name bd_zxj(点位) bd_zd(涨跌点) bd_zdf(涨跌幅%) bd_zs(涨速%)
 *          bd_zdf5 bd_zdf20 nzg_code nzg_name nzg_zdf
 *      ⚠️ A1 没有成交额/资金流，必须靠 A2 或成分股聚合补。
 *   A2 https://proxy.finance.qq.com/ifzqgtimg/appstock/app/board/index?app=openclaw
 *      data.fundflow.{plate,concept,area}.{top,bottom,top_d5,...} + data.rank.*（27 榜）
 *      行：code name zdf cje(万元) hsl zgb("上涨/下跌") zllr zlc zljlr zljlr_d5 zljlr_d20 lzg
 *      ⚠️ 字段是 zlc 不是 zljc；cje/zllr/zlc/zljlr 单位万元 ×1e4 转元。
 *   A3 https://qt.gtimg.cn/q=pt01801081,...（GBK，~ 分隔）单板块快照。
 *      字段位置 f[1]名称 f[3]现价 f[4]昨收 f[5]开 f[31]涨跌 f[32]涨跌幅 f[33]高 f[34]低
 *   A4/A5 https://proxy.finance.qq.com/cgi/cgi-bin/openai/openclaw/proxy?app=openclaw&token=...&dev_id=...
 *      POST {token, route:'query_list_data_by_date', params:{list_codes, date},
 *            skill_name:'westock-data', skill_channel:'skillhub'}
 *      返回 data.data[<listCode>] = {date, list_data:<JSON 字符串，需二次 parse>}
 *      ⚠️ 用户稿给的路径 /cgi/cgi-bin/openclaw/proxy 实测 404，正确路径带 openai 一段。
 */

const { hostOf } = require('./sector-net');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TENCENT_PROXY_HOST = 'proxy.finance.qq.com';
const TENCENT_RANK_URL = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/mktHs/rank';
const TENCENT_BOARD_INDEX_URL = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/board/index?app=openclaw';
const QT_QUOTE_URL = 'https://qt.gtimg.cn/q=';
const PROXY_BASE = 'https://proxy.finance.qq.com/cgi/cgi-bin/openai/openclaw/proxy';

/** kind → A1 的 t 参数。style（风格）没有独立 t，混在 t=02 里按字典区分。 */
const RANK_T = { industry: '01', concept: '02', style: '02', area: '03' };

const DICT_SPEC = [
  { listCode: 'industry_list_sw1', kind: 'industry', level: 1, prefix: 'comp_sw1_' },
  { listCode: 'industry_list_sw2', kind: 'industry', level: 2, prefix: 'comp_sw2_' },
  { listCode: 'industry_list_sw3', kind: 'industry', level: 3, prefix: 'comp_sw3_' },
  { listCode: 'concept_list_area', kind: 'area', level: 0, prefix: 'comp_area_' },
  { listCode: 'concept_list_industry', kind: 'concept', level: 0, prefix: 'comp_indus_' },
  { listCode: 'concept_list_style', kind: 'style', level: 0, prefix: 'comp_style_' },
];
const DICT_LIST_CODES = DICT_SPEC.map((d) => d.listCode);

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function bareCode(v) {
  const m = String(v || '').match(/(\d{6})$/);
  return m ? m[1] : '';
}

let gbkDecoder;
function decodeGbk(buf) {
  if (gbkDecoder !== undefined) return gbkDecoder ? gbkDecoder.decode(buf) : require('./storage').buffer.from(buf).toString('latin1');
  for (const label of ['gb18030', 'gbk', 'gb2312']) {
    try {
      gbkDecoder = new TextDecoder(label);
      return gbkDecoder.decode(buf);
    } catch {
      /* 试下一个 */
    }
  }
  gbkDecoder = null;
  return require('./storage').buffer.from(buf).toString('latin1');
}

/** 腾讯 JSON 拉取：过限速桶 → 校验 HTTP 与 code。A1 偶发 code=-1，默认重试 1 次。 */
async function getTencentJson(url, opts = {}) {
  const { limiter, timeoutMs = 12_000, retries = 1, fetchImpl } = opts;
  const doFetch = fetchImpl || globalThis.fetch;
  let lastErr;
  for (let i = 0; i <= retries; i += 1) {
    try {
      if (limiter) await limiter.acquire(hostOf(url));
      const res = await doFetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: 'https://gu.qq.com/' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j && j.code !== undefined && Number(j.code) !== 0) {
        throw new Error(`腾讯返回 code=${j.code}${j.msg ? ` ${j.msg}` : ''}`);
      }
      return j;
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// A1：板块行情
// ---------------------------------------------------------------------------

/** @returns {Promise<{rows:object[], t:string, at:number}>} */
async function fetchTencentRank(opts = {}) {
  const { kind = 'industry', limiter, logger, pageSize = 1000, fetchImpl } = opts;
  const t = RANK_T[kind];
  if (!t) throw new Error(`未知板块类型 ${kind}`);
  const j = await getTencentJson(`${TENCENT_RANK_URL}?l=${pageSize}&p=1&t=${t}/averatio`, { limiter, fetchImpl });
  const rows = Array.isArray(j?.data) ? j.data : [];
  if (!rows.length) throw new Error(`A1 ${kind} 返回 0 行`);
  if (rows.length >= pageSize) {
    logger?.('warn', `A1 ${kind} 返回 ${rows.length} 行已达 l=${pageSize} 上限，可能被截断`);
  }
  return { rows, t, at: Date.now() };
}

/** A1 行 → Sector 对象（缺失一律 null）。 */
function mapTencentSectorRow(r = {}, opts = {}) {
  const { kind = 'concept', level = 0, updatedAt = Date.now(), fund = null } = opts;
  const f = fund || {};
  const mainNetInflow = num(f.mainNetInflow) ?? num(r.mainNetInflow);
  const amount = num(f.amount) ?? num(r.amount);
  return {
    sectorId: String(r.bd_code || ''),
    name: String(r.bd_name || ''),
    kind,
    level,
    price: num(r.bd_zxj),
    changePct: num(r.bd_zdf),
    change: num(r.bd_zd),
    speed: num(r.bd_zs),
    amount,
    volume: null,
    amplitude: null,
    turnover: num(f.turnover) ?? num(r.hsl),
    volumeRatio: null,
    mainNetInflow,
    superLargeNetInflow: null,
    superLargeRatio: null,
    largeNetInflow: null,
    largeRatio: null,
    mainNetInflowRatio: amount != null && amount > 0 && mainNetInflow != null ? (mainNetInflow / amount) * 100 : null,
    totalCap: null,
    floatCap: null,
    leadingCode: bareCode(f.leadingCode || r.nzg_code),
    leadingName: String(f.leadingName || r.nzg_name || ''),
    leadingChangePct: num(f.leadingChangePct) ?? num(r.nzg_zdf),
    leadingPrice: num(r.nzg_zxj),
    upCount: num(f.upCount) ?? num(r.upCount),
    downCount: num(f.downCount) ?? num(r.downCount),
    changePct5d: num(r.bd_zdf5),
    changePct20d: num(r.bd_zdf20),
    mainNetInflow5d: num(f.mainNetInflow5d) ?? num(r.mainNetInflow5d),
    mainNetInflow20d: num(f.mainNetInflow20d) ?? num(r.mainNetInflow20d),
    constituentCount: 0,
    limitUpCount: null,
    strength: null,
    heat: null,
    rank: 0,
    updatedAt,
    stale: false,
    source: 'tencent-rank',
    // 'tencent-board' = A2 上游直给；'ths-member-sum' = 成分股聚合（派生）；null = 确实没有
    fundSource: num(f.mainNetInflow) != null || num(f.amount) != null ? 'tencent-board' : null,
  };
}

// ---------------------------------------------------------------------------
// A2：板块资金流 + 27 个榜单
// ---------------------------------------------------------------------------

function boardFundPatch(row = {}, label = '') {
  const upDown = String(row.zgb || '').match(/(\d+)\s*\/\s*(\d+)/);
  const patch = {
    amount: num(row.cje) != null ? num(row.cje) * 1e4 : null,
    turnover: num(row.hsl),
    mainNetInflow: num(row.zljlr) != null ? num(row.zljlr) * 1e4 : null,
    mainNetInflow5d: num(row.zljlr_d5) != null ? num(row.zljlr_d5) * 1e4 : null,
    mainNetInflow20d: num(row.zljlr_d20) != null ? num(row.zljlr_d20) * 1e4 : null,
    mainInflow: num(row.zllr) != null ? num(row.zllr) * 1e4 : null,
    mainOutflow: num(row.zlc) != null ? num(row.zlc) * 1e4 : null,
    upCount: upDown ? Number(upDown[1]) : null,
    downCount: upDown ? Number(upDown[2]) : null,
    label,
  };
  if (row.lzg?.code) {
    patch.leadingCode = bareCode(row.lzg.code);
    patch.leadingName = String(row.lzg.name || '');
    patch.leadingChangePct = num(row.lzg.zdf);
  }
  return patch;
}

/** 解析 A2：27 榜 + 6×3 资金流榜合并成 code → 资金流补丁，先出现的非 null 优先。 */
function parseBoardIndex(data = {}) {
  const byCode = new Map();
  const lists = [];
  const put = (row, label) => {
    if (!row?.code) return;
    const code = String(row.code);
    const patch = boardFundPatch(row, label);
    const prev = byCode.get(code);
    if (!prev) {
      byCode.set(code, { code, name: String(row.name || ''), ...patch });
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'label') continue;
      if (prev[k] === null || prev[k] === undefined) prev[k] = v;
    }
    if (!prev.name && row.name) prev.name = String(row.name);
  };

  for (const [scope, group] of Object.entries(data?.fundflow || {})) {
    for (const [key, arr] of Object.entries(group || {})) {
      if (!Array.isArray(arr)) continue;
      lists.push(`fundflow.${scope}.${key}`);
      for (const row of arr) put(row, `fundflow.${scope}.${key}`);
    }
  }
  for (const [key, arr] of Object.entries(data?.rank || {})) {
    if (!Array.isArray(arr)) continue;
    lists.push(`rank.${key}`);
    for (const row of arr) put(row, `rank.${key}`);
  }
  return { byCode, lists: lists.length };
}

async function fetchTencentBoardIndex(opts = {}) {
  const { limiter, logger, fetchImpl } = opts;
  const j = await getTencentJson(TENCENT_BOARD_INDEX_URL, { limiter, fetchImpl });
  const data = j?.data || {};
  const { byCode, lists } = parseBoardIndex(data);
  if (!byCode.size) throw new Error('A2 板块资金流返回空');
  logger?.('debug', `A2 板块资金流：${byCode.size} 个板块 / ${lists} 个榜单`);
  return { byCode, lists, at: Date.now() };
}

// ---------------------------------------------------------------------------
// A3：单板块快照（GBK）
// ---------------------------------------------------------------------------

async function fetchTencentBoardQuotes(codes = [], opts = {}) {
  const { limiter, timeoutMs = 10_000, fetchImpl } = opts;
  const doFetch = fetchImpl || globalThis.fetch;
  const uniq = [...new Set(codes.map((c) => String(c).trim()).filter((c) => /^pt[0-9A-Za-z]+$/.test(c)))];
  if (!uniq.length) return {};
  const out = {};
  for (let i = 0; i < uniq.length; i += 30) {
    const batch = uniq.slice(i, i + 30);
    const url = `${QT_QUOTE_URL}${batch.join(',')}`;
    if (limiter) await limiter.acquire(hostOf(url));
    const res = await doFetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`A3 HTTP ${res.status}`);
    const text = decodeGbk(require('./storage').buffer.from(await res.arrayBuffer()));
    for (const line of text.split(';')) {
      const m = line.match(/v_(pt[0-9A-Za-z]+)="([^"]*)"/);
      if (!m) continue;
      const f = m[2].split('~');
      if (f.length < 35) continue;
      out[m[1]] = {
        sectorId: m[1],
        name: f[1] || '',
        price: num(f[3]),
        prevClose: num(f[4]),
        open: num(f[5]),
        change: num(f[31]),
        changePct: num(f[32]),
        high: num(f[33]),
        low: num(f[34]),
        at: Date.now(),
      };
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// A4/A5：板块字典 + 成分股（一次请求拿全市场，落盘 24h）
// ---------------------------------------------------------------------------

function maskToken(v) {
  const s = String(v || '');
  if (!s) return '(空)';
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

/** 最近交易日（周末回退到周五）。date 参数实测不校验，但仍按语义传。 */
function lastTradingDate(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 板块目录（A5 字典 + A4 成分股），落盘走 sector-cache。
 * @param {{cache:object, limiter?:object, logger?:Function, token?:string, devId?:string,
 *          timeoutMs?:number, fetchImpl?:Function, now?:Function}} opts
 */
function createSectorDirectory(opts = {}) {
  const {
    cache,
    limiter,
    logger,
    token,
    devId,
    timeoutMs = 30_000,
    fetchImpl,
    now = () => Date.now(),
  } = opts;
  const tok = token ?? process.env.TENCENT_WESK_TOKEN ?? '';
  const dev = devId ?? process.env.TENCENT_WESK_DEV_ID ?? '';
  const doFetch = fetchImpl || globalThis.fetch;

  const stats = {
    boardFetches: 0, memberFetches: 0, boardCacheHits: 0, memberCacheHits: 0,
    lastBoardAt: 0, lastMemberAt: 0, lastError: '', requests: 0,
  };

  function requireToken() {
    if (!tok) {
      const err = new Error('缺少 TENCENT_WESK_TOKEN（A4/A5 跳过）');
      err.code = 'TOKEN_MISSING';
      throw err;
    }
  }

  /** A4/A5 共用：一次 POST 拿多个 list_code。 */
  async function queryLists(listCodes, { date = lastTradingDate(new Date(now())) } = {}) {
    requireToken();
    const url = `${PROXY_BASE}?app=openclaw&token=${encodeURIComponent(tok)}&dev_id=${encodeURIComponent(dev)}`;
    if (limiter) await limiter.acquire(hostOf(url));
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://gu.qq.com/',
      },
      body: JSON.stringify({
        token: tok,
        route: 'query_list_data_by_date',
        params: { list_codes: listCodes, date },
        skill_name: 'westock-data',
        skill_channel: 'skillhub',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    stats.requests += 1;
    if (!res.ok) throw new Error(`A4/A5 HTTP ${res.status}`);
    const j = await res.json();
    if (Number(j?.code) !== 0) throw new Error(`A4/A5 code=${j?.code}${j?.msg ? ` ${j.msg}` : ''}`);
    const out = new Map();
    for (const [listCode, v] of Object.entries(j?.data?.data || {})) {
      let rows = [];
      try {
        rows = typeof v?.list_data === 'string' ? JSON.parse(v.list_data) : (v?.list_data || []);
      } catch (e) {
        logger?.('warn', `list_data 解析失败 ${listCode}：${e?.message || e}`);
        continue;
      }
      out.set(listCode, { date: v?.date || '', rows: Array.isArray(rows) ? rows : [] });
    }
    return out;
  }

  // ---------------- A5 字典 ----------------

  function buildBoardRows(payload) {
    const rows = [];
    const seen = new Set();
    for (const spec of DICT_SPEC) {
      const r = payload?.[spec.listCode];
      if (!r) continue;
      for (const row of r.rows || []) {
        const sectorId = String(row.SectorCode || '');
        const name = String(row.SectorName || '');
        if (!sectorId || !name) continue;
        // 同一 pt 码可能同时出现在多级字典里，先到先得：sw1 → sw2 → sw3 → area → indus → style
        if (seen.has(sectorId)) continue;
        seen.add(sectorId);
        rows.push({ sectorId, name, kind: spec.kind, level: spec.level, prefix: spec.prefix, listCode: spec.listCode });
      }
    }
    return rows;
  }

  /**
   * 取字典。返回 {ok:true, rows, at, from} 或 {ok:false, code, error}。
   */
  async function ensureBoards({ force = false } = {}) {
    const disk = force ? null : cache.readBoards();
    if (disk?.ok) {
      stats.boardCacheHits += 1;
      logger?.('debug', `板块字典命中落盘缓存：${disk.rows.length} 个（${Math.round((now() - disk.at) / 3600_000)}h 前写的）`);
      stats.lastBoardAt = disk.at;
      return { ok: true, rows: disk.rows, at: disk.at, from: 'disk' };
    }
    if (disk?.ok === false && disk.code !== 'CACHE_MISSING' && disk.code !== 'CACHE_STALE') {
      logger?.('warn', `板块字典落盘缓存不可用（${disk.code}）：${disk.error?.message || ''}`);
    }
    try {
      const payload = await queryLists(DICT_LIST_CODES);
      const cachePayload = {};
      for (const [k, v] of payload) cachePayload[k] = { at: Date.now(), rows: v.rows };
      const rows = buildBoardRows(cachePayload);
      if (!rows.length) throw new Error('A5 板块字典解析出 0 行');
      const written = cache.writeBoards(rows);
      if (!written.ok) {
        // 落盘失败不影响本轮使用，但必须明确报错（不能静默丢缓存）
        logger?.('warn', `板块字典落盘失败：${written.error?.message || written.code}`);
      }
      stats.boardFetches += 1;
      stats.lastBoardAt = Date.now();
      logger?.('info', `板块字典已刷新：${rows.length} 个板块（${DICT_SPEC.map((d) => `${d.listCode}=${(payload.get(d.listCode)?.rows || []).length}`).join(' ')}）`);
      return { ok: true, rows, at: Date.now(), from: 'net' };
    } catch (e) {
      stats.lastError = e?.message || String(e);
      return { ok: false, code: e?.code || 'A5_FAILED', error: e };
    }
  }

  // ---------------- A4 成分股 ----------------

  function buildMemberRows(boardsRows, payload) {
    const bySector = [];
    let rows = 0;
    // 先按字典顺序铺一遍，保证每个字典板块都有条目（即使上游没返回成分股）
    for (const b of boardsRows) {
      const listCode = `${b.prefix}${b.sectorId}`;
      const v = payload.get(listCode);
      const codes = [];
      for (const row of v?.rows || []) {
        const code = String(row.StockCode || '');
        if (!code) continue;
        codes.push({ code, name: String(row.StockName || '') });
        rows += 1;
      }
      bySector.push({ sectorId: b.sectorId, listCode, codes });
    }
    // 上游可能返回字典里没有的 listCode，别丢（说明字典该更新了）
    for (const [listCode, v] of payload) {
      const m = String(listCode).match(/_(pt\w+)$/);
      if (!m) continue;
      const sectorId = m[1];
      if (bySector.some((x) => x.sectorId === sectorId)) continue;
      const codes = [];
      for (const row of v.rows || []) {
        const code = String(row.StockCode || '');
        if (!code) continue;
        codes.push({ code, name: String(row.StockName || '') });
        rows += 1;
      }
      bySector.push({ sectorId, listCode, codes });
    }
    return { bySector, rows };
  }

  /**
   * 取成分股。返回 {ok:true, bySector, rows, sectors, at, from} 或 {ok:false, code, error}。
   */
  async function ensureMembers({ force = false, boardsRows = null } = {}) {
    const disk = force ? null : cache.readMembers();
    if (disk?.ok) {
      stats.memberCacheHits += 1;
      const bySector = Object.entries(disk.rows).map(([sectorId, obj]) => ({
        sectorId,
        codes: Object.entries(obj || {}).map(([code, name]) => ({ code, name })),
      }));
      logger?.('debug', `成分股命中落盘缓存：${bySector.length} 板块（${Math.round((now() - disk.at) / 3600_000)}h 前写的）`);
      stats.lastMemberAt = disk.at;
      return { ok: true, bySector, rows: bySector.reduce((a, x) => a + x.codes.length, 0), sectors: bySector.length, at: disk.at, from: 'disk' };
    }
    if (disk?.ok === false && disk.code !== 'CACHE_MISSING' && disk.code !== 'CACHE_STALE') {
      logger?.('warn', `成分股落盘缓存不可用（${disk.code}）：${disk.error?.message || ''}`);
    }
    let boards = boardsRows;
    if (!boards) {
      const b = await ensureBoards({ force });
      if (!b.ok) return { ok: false, code: b.code || 'A5_FAILED', error: b.error };
      boards = b.rows;
    }
    try {
      const listCodes = boards.map((b) => `${b.prefix}${b.sectorId}`);
      const t0 = Date.now();
      const payload = await queryLists(listCodes);
      const { bySector, rows } = buildMemberRows(boards, payload);
      if (!rows) throw new Error('A4 成分股解析出 0 行');
      const written = cache.writeMembers(bySector);
      if (!written.ok) {
        logger?.('warn', `成分股落盘失败：${written.error?.message || written.code}`);
      } else if (written.droppedSectors || written.droppedMembers) {
        logger?.('warn', `成分股落盘被裁剪：丢 ${written.droppedSectors} 个板块 / ${written.droppedMembers} 只`);
      }
      stats.memberFetches += 1;
      stats.lastMemberAt = Date.now();
      logger?.('info', `成分股已刷新：${bySector.length} 板块 / ${rows} 行（单请求 ${Date.now() - t0}ms）`);
      return { ok: true, bySector, rows, sectors: bySector.length, at: Date.now(), from: 'net' };
    } catch (e) {
      stats.lastError = e?.message || String(e);
      return { ok: false, code: e?.code || 'A4_FAILED', error: e };
    }
  }

  function status() {
    return {
      token: tok ? maskToken(tok) : '(缺失)',
      devId: dev ? maskToken(dev) : '(缺失)',
      boardFetches: stats.boardFetches,
      memberFetches: stats.memberFetches,
      boardCacheHits: stats.boardCacheHits,
      memberCacheHits: stats.memberCacheHits,
      lastBoardAt: stats.lastBoardAt,
      lastMemberAt: stats.lastMemberAt,
      requests: stats.requests,
      lastError: stats.lastError,
    };
  }

  return {
    ensureBoards,
    ensureMembers,
    status,
    hasToken: Boolean(tok),
    paths: { boardsPath: cache.boardsPath, membersPath: cache.membersPath },
    DICT_SPEC,
    _queryLists: queryLists,
  };
}

module.exports = {
  TENCENT_PROXY_HOST,
  TENCENT_RANK_URL,
  TENCENT_BOARD_INDEX_URL,
  PROXY_BASE,
  RANK_T,
  DICT_SPEC,
  DICT_LIST_CODES,
  UA,
  num,
  bareCode,
  decodeGbk,
  getTencentJson,
  fetchTencentRank,
  mapTencentSectorRow,
  parseBoardIndex,
  fetchTencentBoardIndex,
  fetchTencentBoardQuotes,
  maskToken,
  lastTradingDate,
  createSectorDirectory,
};
