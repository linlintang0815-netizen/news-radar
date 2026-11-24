'use strict';

/**
 * 同花顺热榜抓取层（人气榜）。
 *
 * 数据源：`https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock`
 * （`stock_type=a&type=hour&list_type=normal`，即「小时人气榜」）。
 *
 * 鉴权：需要同花顺的 `v` token。算法是同花顺自己的混淆脚本，逐字节 vendor 在
 * `src/main/hotpool-ths-vendor.js`（来源 `_nr-core-ref/core/sectors/vendor/ths.js`，MIT）。
 * 用法与线上 akshare 一致：`eval` 出 `v` 再调用 → 60 字符。
 *
 * ⚠️ token 是消耗品：实测一个 token 大约只能用 9 次，第 10 次 401。
 *    所以这里做两件事：① TTL 10 分钟；② 使用计数到 8 就换新的（阈值 8）。
 *    401/403/响应过短也立即换 token 重试。
 *
 * ⚠️ 编码：实测该接口回的是 **UTF-8 JSON**（不是 GBK），所以先按 UTF-8 解析，
 *    失败再退 GBK —— 直接 GBK 解会把中文全打成乱码。见报告。
 *
 * 缺失一律 null：探不通就返回 { ok:false }，绝不编热度数字。
 */

const { decodeGbk, feedError } = require('./http-utils.js');
const { createRateLimiter, num } = require('./hotpool-push2ex.js');

const THS_HOT_URL =
  'https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock?stock_type=a&type=hour&list_type=normal';
const THS_REFERER = 'http://q.10jqka.com.cn/';
const THS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const THS_TOKEN_TTL_MS = 10 * 60_000;
const THS_TOKEN_MAX_USES = 8;
const THS_TOKEN_LEN = 60;

/** 同花顺两个 host 分开限速：dq 是 JSON 接口（1/s 保守），q 是页面（2/s）。 */
const THS_HOST_LIMITS = {
  'dq.10jqka.com.cn': 1,
  'q.10jqka.com.cn': 2,
};

let sharedThsLimiter = null;
function defaultThsLimiter() {
  if (!sharedThsLimiter) sharedThsLimiter = createRateLimiter({ maxPerSec: 2, burst: 2, hostLimits: THS_HOST_LIMITS });
  return sharedThsLimiter;
}

// ---------------------------------------------------------------------------
// v token
// ---------------------------------------------------------------------------

let tokenFn = null;

/** 惰性加载 vendor 脚本并取出 `v`。 */
function loadTokenFn() {
  if (tokenFn) return tokenFn;
  try {
    // eslint-disable-next-line global-require
    const mod = require('./hotpool-ths-vendor.js');
    const fn = typeof mod === 'function' ? mod : mod && typeof mod.default === 'function' ? mod.default : null;
    if (!fn) throw new Error('vendor 未导出 v()');
    tokenFn = fn;
    return tokenFn;
  } catch (e) {
    throw feedError('同花顺鉴权脚本不可用，热榜已跳过', `load ths vendor failed: ${e.message}`);
  }
}

let cachedToken = { token: null, issuedAt: 0, uses: 0 };

/**
 * 取一个可用 token（必要时换新的）。
 * @param {{force?:boolean, now?:number}} [opts]
 */
function issueThsToken({ force = false, now = Date.now() } = {}) {
  const fn = loadTokenFn();
  const fresh =
    cachedToken.token && !force && now - cachedToken.issuedAt < THS_TOKEN_TTL_MS && cachedToken.uses < THS_TOKEN_MAX_USES;
  if (fresh) {
    cachedToken.uses += 1;
    return cachedToken.token;
  }
  const token = String(fn() || '').trim();
  if (token.length !== THS_TOKEN_LEN) {
    throw feedError('同花顺鉴权 token 生成失败，热榜已跳过', `ths token length=${token.length}`);
  }
  cachedToken = { token, issuedAt: now, uses: 1 };
  return token;
}

/** token 池状态（探针 / 日志用）。 */
function thsTokenStatus() {
  return {
    hasToken: Boolean(cachedToken.token),
    issuedAt: cachedToken.issuedAt,
    ageMs: cachedToken.issuedAt ? Date.now() - cachedToken.issuedAt : null,
    uses: cachedToken.uses,
    ttlMs: THS_TOKEN_TTL_MS,
    maxUses: THS_TOKEN_MAX_USES,
  };
}

/** 清空 token 缓存（探针里验证「换 token」用）。 */
function resetThsTokenCache() {
  cachedToken = { token: null, issuedAt: 0, uses: 0 };
}

/** 日志里只留首尾，别把整串 token 写进日志。 */
function maskToken(token) {
  const s = String(token || '');
  if (s.length < 12) return '***';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function thsHeaders(token, { referer = THS_REFERER } = {}) {
  return {
    'User-Agent': THS_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    Referer: referer,
    Cookie: `v=${token}`,
    'hexin-v': token,
  };
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * 解析热榜响应。先 UTF-8 后 GBK（实测该接口是 UTF-8 JSON）。
 * @returns {?Array<object>} 解析不出结构就返回 null（调用方据此换 token 重试）
 */
function parseThsHot(buf) {
  const utf8 = buf.toString('utf8');
  let j = null;
  try {
    j = JSON.parse(utf8);
  } catch {
    try {
      j = JSON.parse(decodeGbk(buf));
    } catch {
      return null;
    }
  }
  const list = j && j.data && j.data.stock_list;
  if (!Array.isArray(list)) return null;
  return list.map(mapThsRow).filter((r) => r && r.code);
}

/** 热榜行 → 领域对象。 */
function mapThsRow(x = {}) {
  const code = x.code == null ? '' : String(x.code).trim();
  if (!code) return null;
  const tag = x.tag && typeof x.tag === 'object' ? x.tag : {};
  const concepts = Array.isArray(tag.concept_tag)
    ? tag.concept_tag.map((s) => String(s).trim()).filter(Boolean)
    : null;
  return {
    code,
    name: x.name ?? null,
    hotOrder: num(x.order), // 人气排名，1 起
    hotRate: num(x.rate), // 热度值（字符串，上游就是字符串）
    changePct: num(x.rise_and_fall),
    rankChange: num(x.hot_rank_chg),
    popularityTag: tag.popularity_tag ?? null,
    concepts,
    summary: x.analyse_title ?? null,
    analyse: x.analyse ?? null,
    source: 'ths-hot',
  };
}

/**
 * 拉同花顺人气榜。
 *
 * @param {{limiter?:object, timeoutMs?:number, retries?:number, logger?:Function}} [opts]
 * @returns {Promise<{ok:boolean, rows:Array, count:number, tokenStatus:object, error:?string}>}
 */
async function fetchThsHot(opts = {}) {
  const limiter = opts.limiter || defaultThsLimiter();
  const timeoutMs = opts.timeoutMs || 20_000;
  const retries = Number.isFinite(opts.retries) ? opts.retries : 2;
  const logger = opts.logger || (() => {});

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let token;
    try {
      token = issueThsToken();
    } catch (e) {
      // token 都拿不到就别打了（vendor 缺失是本地问题，重试也没用）
      return { ok: false, rows: [], count: 0, tokenStatus: thsTokenStatus(), error: e.message };
    }

    try {
      await limiter.acquire(new URL(THS_HOT_URL).host);
      // 这里用原生 fetch 而不是 http-utils 的 fetchText：token 轮换要读 HTTP 状态码
      // （401/403），而 fetchText 把非 2xx 一律压成 null。
      const res = await fetch(THS_HOT_URL, { headers: thsHeaders(token), signal: AbortSignal.timeout(timeoutMs) });

      if (res.status === 401 || res.status === 403) {
        lastErr = feedError('同花顺热榜鉴权失效，已换 token 重试', `ths HTTP ${res.status}`);
        logger(`[ths] HTTP ${res.status}，换 token 重试（${maskToken(token)}）`);
        issueThsToken({ force: true });
        continue;
      }
      if (!res.ok) {
        lastErr = feedError('同花顺热榜暂时不可用，请稍后重试', `ths HTTP ${res.status}`);
        continue;
      }

      const buf = require('./storage').buffer.from(await res.arrayBuffer());
      if (buf.length < 8) {
        // 太短基本是反爬占位页，换 token 再试
        lastErr = feedError('同花顺热榜响应异常，已换 token 重试', `ths short body ${buf.length}B`);
        issueThsToken({ force: true });
        continue;
      }

      const rows = parseThsHot(buf);
      if (!rows || rows.length === 0) {
        lastErr = feedError('同花顺热榜解析为空，已换 token 重试', 'ths empty parse');
        issueThsToken({ force: true });
        continue;
      }
      return { ok: true, rows, count: rows.length, tokenStatus: thsTokenStatus(), error: null };
    } catch (e) {
      // 网络层失败不换 token（token 没问题，是网的问题）
      lastErr = e;
      logger(`[ths] 请求失败：${e && e.message ? e.message : e}`);
    }
  }

  return { ok: false, rows: [], count: 0, tokenStatus: thsTokenStatus(), error: lastErr ? lastErr.message : 'fetch failed' };
}

module.exports = {
  THS_HOT_URL,
  THS_REFERER,
  THS_TOKEN_TTL_MS,
  THS_TOKEN_MAX_USES,
  THS_TOKEN_LEN,
  loadTokenFn,
  issueThsToken,
  thsTokenStatus,
  resetThsTokenCache,
  maskToken,
  thsHeaders,
  parseThsHot,
  mapThsRow,
  fetchThsHot,
  defaultThsLimiter,
};
