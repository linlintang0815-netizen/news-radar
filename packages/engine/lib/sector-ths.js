'use strict';

/**
 * 同花顺数据源 —— 端侧化第 ②a 阶段。
 *
 * v token 算法在 vendor/ths.js（从 _nr-core-ref/core/sectors/vendor/ths.js 原样复制，40364B）。
 * 实测 token 恒为 60 字符；请求头必须同时带 Cookie: v=<token> 与 hexin-v: <token>。
 * 实测（2026-11-23，本机直连）：
 *   · 每请求换一个新 token 连打 60 次（1 req/s）→ 0 失败；
 *   · tokenMaxUses=8 连打 → 第 40 次稳定 401（约第 5 个 token 的第 8 次使用）。
 * 所以默认 TOKEN_MAX_USES = 1（每请求轮换），代价只是多求值一次 v()。
 *   · 401/403/响应过短（<800B）判为反爬，清 token + 冷却后重试
 *
 * B3 全市场个股资金流：
 *   http://data.10jqka.com.cn/funds/ggzjl/field/code/order/desc/ajax/1/free/1/
 *   第 1 页用短形式，之后 /page/N/ajax/1/free/1/；105 页 × 50 ≈ 5250 只；GBK。
 *   一轮 105 页 × 1 req/s ≈ 105 秒，必须后台跑，不能阻塞 UI。
 *   只发布 complete 的一轮（覆盖到 page_info 声明的总页数）。
 *
 * B1/B2 板块成分股（A4 不可用时的兜底）：
 *   http://q.10jqka.com.cn/thshy/detail/code/<code>/field/199112/order/desc/page/<N>/ajax/1
 *   路径顺序必须 detail/code/{code}/field/{f}/order/desc/page/{n}/ajax/1；GBK；每页 20。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;
const { hostOf } = require('./sector-net');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TOKEN_LEN = 60;
const FUNDFLOW_URL = 'https://data.10jqka.com.cn/funds/ggzjl/field/code/order/desc/ajax/1/free/1/';
const SECTOR_LIST_URL = 'https://q.10jqka.com.cn/thshy/detail/code/%s/field/199112/order/desc/page/%s/ajax/1';
const FUNDFLOW_FILE_NAME = '.newsradar-sector-fundflow.json';
const FUNDFLOW_TTL_MS = 6 * 3600_000;
const FUNDFLOW_MAX_BYTES = 4 * 1024 * 1024;
const BACKOFF_STEPS_MS = [5_000, 30_000, 300_000];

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

/** 从 ths.js 源里求出 v() 函数；拿不到就返回 null。 */
function loadTokenFn(vendorPath = path.join(__dirname, 'vendor', 'ths.js')) {
  try {
    const src = fs.readFileSync(vendorPath, 'utf8');
    const fn = new Function(`${src}\n;return typeof v === 'function' ? v : null;`)();
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

/** 股票字段解析：去 万/亿，解析不了一律 null。 */
function num(text) {
  const raw = String(text ?? '').replace(/[,%＋+\s]/g, '').replace(/[－—]/g, '-');
  if (!raw) return null;
  const m = raw.match(/^-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const v = Number(m[0]);
  if (!Number.isFinite(v)) return null;
  if (raw.includes('亿')) return v * 1e8;
  if (raw.includes('万')) return v * 1e4;
  return v;
}

/** 把同花顺原始代码（sh/sz/bj 前缀或纯 6 位）规范化成 6 位。 */
function normStockCode(raw) {
  const s = String(raw || '').trim();
  const bare = s.match(/(\d{6})(?:\.\w+)?$/)?.[1] || s;
  return bare.padStart(6, '0');
}

/**
 * 涨停判定：主板 10% / 创业·科创 20% / 北交所 30% / ST 5%。
 * 留 0.2 个百分点容差（B3 快照涨幅只有两位小数，还有四舍五入）。
 */
function isLimitUp(code, name, changePct) {
  const pct = Number(changePct);
  if (!Number.isFinite(pct)) return false;
  const c = normStockCode(code);
  const bj = /^(8|4|9)/.test(c);
  const growth = /^(300|301|688)/.test(c);
  const st = /ST/i.test(String(name || ''));
  const limit = bj ? 30 : growth ? 20 : st ? 5 : 10;
  return pct >= limit - 0.2;
}

/** 同花顺 HTML 表格解析。 */
function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHtmlRows(html, { minCells = 9 } = {}) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(String(html || ''))) !== null) {
    const cells = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let c;
    while ((c = tdRe.exec(m[1])) !== null) cells.push(stripTags(c[1]));
    if (cells.length >= minCells) rows.push(cells);
  }
  return rows;
}

/** 解析分页信息，返回 {current,total}。 */
function parsePageInfo(html) {
  const s = String(html || '');
  const m = s.match(/page_info[^>]*>\s*(\d+)\s*\/\s*(\d+)/i);
  if (m) return { current: Number(m[1]), total: Number(m[2]) };
  const m2 = s.match(/(\d+)\s*\/\s*(\d+)\s*<\/div>/i);
  if (m2) return { current: Number(m2[1]), total: Number(m2[2]) };
  return null;
}

/** 上海/深圳交易日（Asia/Shanghai）。 */
function tradingDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  return parts;
}

/**
 * 同花顺 HTTP 客户端（v token 自动轮换）。
 */
function createThsClient(opts = {}) {
  const {
    logger, fetchImpl, timeoutMs = 12_000, tokenTtlMs = 10 * 60_000,
    tokenMaxUses = 1, vendorPath,
  } = opts;
  const doFetch = fetchImpl || globalThis.fetch;
  const tokenFn = loadTokenFn(vendorPath);
  const stats = { tokenIssues: 0, tokenUses: 0, bans: 0, retries: 0, requests: 0, lastTokenAt: 0, lastError: '' };
  let token = '';
  let tokenIssuedAt = 0;
  let tokenUses = 0;
  let bannedUntil = 0;

  function issueThsToken() {
    if (!tokenFn) {
      const e = new Error('同花顺 v token 算法不可用（vendor/ths.js 缺失或无法求值）');
      e.code = 'THS_TOKEN_UNAVAILABLE';
      throw e;
    }
    let t = '';
    try {
      t = String(tokenFn() || '');
    } catch (e) {
      stats.lastError = e?.message || String(e);
      const err = new Error(`同花顺 v token 生成失败：${stats.lastError}`);
      err.code = 'THS_TOKEN_FAILED';
      throw err;
    }
    if (t.length !== TOKEN_LEN) {
      const err = new Error(`同花顺 v token 长度异常（${t.length}，期望 ${TOKEN_LEN}）`);
      err.code = 'THS_TOKEN_INVALID';
      throw err;
    }
    token = t;
    tokenIssuedAt = Date.now();
    tokenUses = 0;
    stats.tokenIssues += 1;
    stats.tokenUses = 0;
    stats.lastTokenAt = tokenIssuedAt;
    logger?.('debug', '同花顺 v token 已轮换');
    return token;
  }

  function currentToken() {
    const expired = Date.now() - tokenIssuedAt > tokenTtlMs;
    if (!token || expired || tokenUses >= tokenMaxUses) issueThsToken();
    tokenUses += 1;
    stats.tokenUses = tokenUses;
    return token;
  }

  function clearToken(reason, cooldownMs = 20_000) {
    if (token) logger?.('warn', `同花顺 token 失效（${reason}），清除`);
    token = '';
    tokenIssuedAt = 0;
    tokenUses = 0;
    bannedUntil = Date.now() + cooldownMs;
    stats.bans += 1;
  }

  function thsHeaders(t) {
    return {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: 'http://q.10jqka.com.cn/',
      Cookie: `v=${t}`,
      'hexin-v': t,
    };
  }

  /**
   * 拉同花顺 HTML（GBK）。401/403/过短响应判为反爬，清 token 重试。
   * @returns {Promise<{text:string, buf:Buffer}>}
   */
  async function thsFetchText(url, { minBytes = 800, retries = 2 } = {}) {
    if (Date.now() < bannedUntil) {
      const err = new Error(`同花顺反爬冷却中（${Math.ceil((bannedUntil - Date.now()) / 1000)}s）`);
      err.code = 'THS_BANNED';
      throw err;
    }
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const t = currentToken();
        const res = await doFetch(url, { headers: thsHeaders(t), signal: AbortSignal.timeout(timeoutMs) });
        stats.requests += 1;
        if (res.status === 401 || res.status === 403) {
          clearToken(`HTTP ${res.status}`);
          lastErr = new Error(`同花顺 HTTP ${res.status}`);
          err_code(lastErr, 'THS_FORBIDDEN');
          continue;
        }
        if (!res.ok) {
          lastErr = new Error(`同花顺 HTTP ${res.status}`);
          err_code(lastErr, 'THS_HTTP');
          continue;
        }
        const buf = require('./storage').buffer.from(await res.arrayBuffer());
        if (buf.length < minBytes) {
          // 反爬通常返回一段 <800B 的 chameleon 脚本
          clearToken(`响应过短 ${buf.length}B`, 120_000);
          lastErr = new Error(`同花顺响应过短（${buf.length}B），疑似反爬`);
          err_code(lastErr, 'THS_ANTIBOT');
          continue;
        }
        return { text: decodeGbk(buf), buf };
      } catch (e) {
        lastErr = e;
        if (e?.code === 'THS_FORBIDDEN' || e?.code === 'THS_ANTIBOT') continue;
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
          stats.lastError = e.message;
          err_code(e, 'THS_TIMEOUT');
        }
      }
    }
    throw lastErr || new Error('同花顺请求失败');
  }

  function err_code(e, code) {
    try {
      e.code = code;
    } catch {
      /* ignore */
    }
    return e;
  }

  return {
    thsFetchText,
    parseHtmlRows,
    parsePageInfo,
    num,
    normStockCode,
    decodeGbk,
    issueThsToken,
    status: () => ({
      hasToken: Boolean(tokenFn),
      token: token ? `${token.slice(0, 6)}****` : '(未签发)',
      tokenIssues: stats.tokenIssues,
      tokenUses: stats.tokenUses,
      bans: stats.bans,
      requests: stats.requests,
      bannedRemainingMs: Math.max(0, bannedUntil - Date.now()),
      lastError: stats.lastError,
    }),
  };
}

/**
 * B3 全市场个股资金流快照。只落盘 complete 的一轮。
 */
function createThsFundFlow(opts = {}) {
  const {
    cacheDir,
    logger,
    limiter,
    client,
    fetchImpl,
    now = () => Date.now(),
    ttlMs = FUNDFLOW_TTL_MS,
    pagesMax = 130,
  } = opts;
  const file = cacheDir ? path.join(cacheDir, FUNDFLOW_FILE_NAME) : null;
  const stats = { fetches: 0, complete: 0, dropped: 0, lastAt: 0, lastRows: 0, lastError: '', lastTradingDay: '' };

  function readSnapshot() {
    if (!file) return null;
    try {
      if (!fs.existsSync(file)) return null;
      const st = fs.statSync(file);
      if (st.size > FUNDFLOW_MAX_BYTES) return null;
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (r?.version !== 1 || !r?.rows || typeof r.rows !== 'object') return null;
      if (r.tradingDay && r.tradingDay !== tradingDay(new Date(now()))) return null; // 跨交易日弃用
      const rows = r.rows;
      if (!Object.keys(rows).length) return null;
      return { at: Number(r.at || 0), rows, tradingDay: r.tradingDay || '' };
    } catch {
      return null;
    }
  }

  function writeSnapshot(rows, at) {
    if (!file) return { ok: false, code: 'NO_CACHE_DIR' };
    try {
      const payload = { version: 1, at, tradingDay: tradingDay(new Date(at)), count: Object.keys(rows).length, rows };
      const tmp = `${file}.tmp-${process.pid}-${at}`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, file);
      return { ok: true, count: payload.count };
    } catch (e) {
      return { ok: false, code: 'WRITE_FAILED', error: e };
    }
  }

  /** 解析一行资金流。列序：0 序号 1 代码 2 简称 3 最新价 4 涨跌幅 5 换手率 6 流入 7 流出 8 净额 9 成交额 10 大单流入 */
  function parseRow(cells) {
    if (cells.length < 9) return null;
    const code = normStockCode(cells[1]);
    if (!code) return null;
    return {
      code,
      name: String(cells[2] || ''),
      price: num(cells[3]),
      changePct: num(cells[4]),
      turnover: num(cells[5]),
      inflow: num(cells[6]),
      outflow: num(cells[7]),
      netInflow: num(cells[8]),
      amount: num(cells[9]),
      bigInflow: num(cells[10]),
      bigInflowRatio: null,
    };
  }

  function fundFlowUrl(page = 1) {
    return page <= 1 ? FUNDFLOW_URL : FUNDFLOW_URL.replace(/\/ajax\/1\/free\/1\/$/, `/page/${page}/ajax/1/free/1/`);
  }

  /**
   * 抓一轮全市场资金流。返回 {ok, complete, rows, page, totalPages, at, error}。
   * complete = 覆盖到 page_info 声明的总页数（否则调用方不得当快照）。
   */
  async function fetchAll({ maxPages = pagesMax } = {}) {
    const byCode = new Map();
    let page = 1;
    let totalPages = 1;
    const t0 = Date.now();
    try {
      // 第 1 页：顺带拿总页数
      const first = await fetchPage(1);
      if (!first) return { ok: false, complete: false, rows: byCode, error: new Error('B3 第 1 页失败') };
      totalPages = first.pageInfo?.total || 1;
      for (const r of first.rows) byCode.set(r.code, r);
      const cap = Math.min(totalPages, maxPages);
      for (page = 2; page <= cap; page += 1) {
        // 单页失败先原地重试 2 次（每次重试都会换新 token），再放弃整轮。
        let r = null;
        for (let attempt = 0; attempt < 3 && !r; attempt += 1) {
          if (attempt) await new Promise((rs) => setTimeout(rs, 1500 * attempt));
          r = await fetchPage(page);
        }
        if (!r) break;
        for (const row of r.rows) byCode.set(row.code, row);
      }
      const complete = byCode.size > 0 && page > cap;
      const at = Date.now();
      if (complete) {
        const w = writeSnapshot(Object.fromEntries(byCode), at);
        if (!w.ok) logger?.('warn', `B3 资金流落盘失败：${w.error?.message || w.code}`);
        stats.complete += 1;
        stats.lastAt = at;
        stats.lastRows = byCode.size;
        stats.lastTradingDay = tradingDay(new Date(at));
      } else {
        stats.dropped += 1;
        logger?.('warn', `B3 资金流本轮不完整（${byCode.size} 只 / 期望 ${totalPages} 页），不落盘`);
      }
      stats.fetches += 1;
      logger?.('info', `B3 资金流：${byCode.size} 只（${page - 1}/${totalPages} 页，${Date.now() - t0}ms，complete=${complete}）`);
      return { ok: true, complete, rows: byCode, page: page - 1, totalPages, at };
    } catch (e) {
      stats.lastError = e?.message || String(e);
      logger?.('warn', `B3 资金流失败：${stats.lastError}`);
      return { ok: false, complete: false, rows: byCode, error: e };
    }
  }

  async function fetchPage(page) {
    const url = fundFlowUrl(page);
    try {
      if (limiter) await limiter.acquire(hostOf(url));
      const { text } = await client.thsFetchText(url, { minBytes: 800 });
      const rows = client.parseHtmlRows(text, { minCells: 9 }).map(parseRow).filter(Boolean);
      const pageInfo = client.parsePageInfo(text);
      return { rows, pageInfo };
    } catch (e) {
      stats.lastError = e?.message || String(e);
      logger?.('warn', `B3 资金流第 ${page} 页失败：${stats.lastError}`);
      return null;
    }
  }

  function snapshot() {
    const disk = readSnapshot();
    if (disk) return { ...disk, from: 'disk' };
    return { at: 0, rows: {}, tradingDay: '', from: 'none' };
  }

  /**
   * 按板块聚合资金流。覆盖率 <90% 直接返回 null —— 宁缺勿造。
   * @param {{sectorId:string, codes:Array<{code:string}>}} members
   * @param {Map<string,object>|object} fundByCode
   */
  function aggregateSectorFunds(members, fundByCode) {
    const map = fundBycodeToMap(fundByCode);
    const codes = (members?.codes || []).map((c) => (typeof c === 'string' ? c : c?.code)).filter(Boolean).map(normStockCode);
    if (!codes.length) return null;
    let covered = 0;
    let upCount = 0;
    let downCount = 0;
    let mainNetInflow = 0;
    let amount = 0;
    for (const code of codes) {
      const f = map.get(code);
      if (!f || f.netInflow == null) continue;
      covered += 1;
      mainNetInflow += f.netInflow;
      if (f.amount != null) amount += f.amount;
      if (f.changePct == null) continue;
      if (f.changePct > 0) upCount += 1;
      else if (f.changePct < 0) downCount += 1;
    }
    const ratio = covered / codes.length;
    return {
      mainNetInflow: ratio >= 0.9 ? mainNetInflow : null,
      mainNetInflowRatio: amount > 0 && ratio >= 0.9 ? (mainNetInflow / amount) * 100 : null,
      amount: ratio >= 0.9 ? amount : null,
      upCount,
      downCount,
      covered,
      memberCount: codes.length,
      coverage: ratio,
      complete: ratio >= 0.9,
    };
  }

  function fundBycodeToMap(fundByCode) {
    if (!fundByCode) return new Map();
    if (fundByCode instanceof Map) return fundByCode;
    const m = new Map();
    for (const [code, v] of Object.entries(fundByCode)) m.set(normStockCode(code), v);
    return m;
  }

  /**
   * 板块成分股当日涨停数：成分股 ∩ B3 快照里的涨停股。
   * A1/A2 都不给这一列，线上口径也是「成分股 ∩ 当日涨停池」；这里复用本地 B3 快照，零额外请求。
   * 覆盖率 <90% 返回 null（宁缺勿造，界面显示「—」）。
   * @param {{sectorId:string, codes:Array<{code:string}>}} members
   * @param {Map<string,object>|object} fundByCode
   * @returns {?number}
   */
  function countSectorLimitUps(members, fundByCode) {
    const map = fundBycodeToMap(fundByCode);
    const codes = (members?.codes || []).map((c) => (typeof c === 'string' ? c : c?.code)).filter(Boolean).map(normStockCode);
    if (!codes.length) return null;
    let covered = 0;
    let limitUp = 0;
    for (const code of codes) {
      const f = map.get(code);
      if (!f || f.netInflow == null) continue;
      covered += 1;
      if (isLimitUp(code, f.name, f.changePct)) limitUp += 1;
    }
    return covered / codes.length >= 0.9 ? limitUp : null;
  }

  return {
    fetchAll,
    snapshot,
    aggregateSectorFunds,
    countSectorLimitUps,
    fundFlowUrl,
    file,
    stats: () => ({ ...stats, path: file }),
  };
}

// ---------------------------------------------------------------------------
// B1/B2 板块成分股兜底（A4 token 不可用时）
// ---------------------------------------------------------------------------

/**
 * 抓单个同花顺板块成分股（GBK，每页 20）。
 * @returns {Promise<{codes:Array<{code:string,name:string}>, totalPages:number, at:number}>}
 */
async function fetchThsSectorMembers(sectorCode, opts = {}) {
  const { client, limiter, maxPages = 40, maxRequests = 0, logger } = opts;
  const url = (page) => SECTOR_LIST_URL.replace('%s', encodeURIComponent(sectorCode)).replace('%s', String(page));
  const out = [];
  let page = 1;
  let totalPages = 1;
  let used = 0;
  const t0 = Date.now();
  while (page <= Math.min(totalPages, maxPages)) {
    if (maxRequests && used >= maxRequests) {
      logger?.('debug', `B1 成分股 ${sectorCode} 达到请求预算 ${maxRequests}，停止`);
      break;
    }
    used += 1;
    const u = url(page);
    try {
      if (limiter) await limiter.acquire(hostOf(u));
      const { text } = await client.thsFetchText(u, { minBytes: 400 });
      const rows = client.parseHtmlRows(text, { minCells: 3 });
      for (const cells of rows) {
        // B1/B2 列：0 序号 1 代码 2 简称 3 最新价 4 涨跌幅 5 换手率 6 净流入率 7 净流入额
        const code = normStockCode(cells[1]);
        if (!code) continue;
        out.push({ code, name: String(cells[2] || '') });
      }
      const info = client.parsePageInfo(text);
      if (info?.total) totalPages = info.total;
      if (!info && page === 1) totalPages = 1;
    } catch (e) {
      logger?.('warn', `B1 成分股 ${sectorCode} 第 ${page} 页失败：${e?.message || e}`);
      break;
    }
    page += 1;
  }
  const at = Date.now();
  return { codes: out, totalPages, pages: page - 1, at, elapsedMs: at - t0 };
}

module.exports = {
  UA,
  FUNDFLOW_URL,
  SECTOR_LIST_URL,
  FUNDFLOW_FILE_NAME,
  FUNDFLOW_TTL_MS,
  BACKOFF_STEPS_MS,
  decodeGbk,
  loadTokenFn,
  num,
  normStockCode,
  isLimitUp,
  stripTags,
  parseHtmlRows,
  parsePageInfo,
  tradingDay,
  createThsClient,
  createThsFundFlow,
  fetchThsSectorMembers,
};
