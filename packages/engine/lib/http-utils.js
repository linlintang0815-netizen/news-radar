'use strict';

/**
 * HTTP 工具层 —— 全仓取远程数据的统一入口（移植自 _nr-core-ref/core/http-utils.js，语义一致）。
 *
 * 为什么要有这一个文件：
 *   改版前，5 个快讯源、腾讯行情、三个榜单各自 fetch、各自 catch、各自决定
 *   「失败了该返回什么」。于是同一个上游挂掉，在不同接口上长成了不同的样子：
 *     · /api/feed     → 少几条新闻（看不出来是失败）
 *     · /api/hotpool  → 涨停 0 家、龙虎榜 0 条（看起来像「今天没涨停」，最骗人）
 *     · /api/ranking  → 均涨 +0.00%（假的 0）
 *   收口之后，「失败」在全仓只有一种表达：**返回 null，或者抛一个带中文 message 的
 *   feedError**。任何调用方都不允许再自己编一个 0 / 空数组出来冒充正常。
 *
 * 报错约定（本文件最重要的一段，改动前先读）：
 *   客户端（web/ 与 App）会把响应体里的 error 原样渲染给用户，所以：
 *     · error.message  → 必须是给用户看的中文一句话（feedError 负责保证）
 *     · error.detail   → 技术细节（host、HTTP 状态、URL），**只进服务端日志**
 *     · 英文内建错误（ENOENT / ECONNRESET / fetch failed / HTTP 404）绝不允许
 *       直接漏到前端 —— userMessage() 用「含不含中文」把这类消息拦下来换掉。
 *
 * 桌面版只取用了一部分（fetchText / decodeGbk / feedError / errorDetail /
 * userMessage / createUpstreamGuard），其余逐 host 重试函数一并搬过来保持语义对齐，
 * 便于与线上 core/ 对照排查。
 */

/** 默认 UA。调用方传 headers 时会整体展开覆盖这两个默认值。 */
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/**
 * 取一个 URL 的原始字节。
 *
 * 返回 Buffer 而不是 text：腾讯行情是 GBK/GB18030，直接 res.text() 一定乱码，
 * 必须先拿 ArrayBuffer 再交给 TextDecoder（见 decodeGbk）。
 *
 * 失败一律返回 null（不抛）—— 取原始字节是「尽力而为」的操作，
 * 要不要把 null 升级成用户可见的报错，由调用方按业务决定。
 *
 * @param {string} url
 * @param {{timeoutMs?:number, headers?:Record<string,string>, [k:string]:any}} [opts]
 * @returns {Promise<Buffer|null>}
 */
async function fetchText(url, opts = {}) {
  const { timeoutMs = 10_000, headers, ...rest } = opts;
  const ctrl = new AbortController();
  // 用 AbortController 而不是 AbortSignal.timeout：后者是 Node 20+ 才有的，
  // 而且它无法在 finally 里精确回收定时器。
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...rest,
      redirect: 'follow',
      headers: { 'User-Agent': DEFAULT_UA, accept: '*/*', ...(headers || {}) },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return require('./storage').buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GBK 缓冲区 → 字符串。
 * 绝大多数运行时都有 'gbk'（它是 'gb18030' 的别名），但不同 Node 构建的
 * ICU 数据不完全一致，所以失败时退回 utf8 —— 乱码也比抛异常强：
 * 行情解析最多是这一只票取不到，不该让整批请求报废。
 */
function decodeGbk(buffer) {
  if (!buffer) return '';
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

/** 取 JSON。拿不到字节或解析失败都返回 null（理由同 fetchText）。 */
async function fetchJson(url, opts = {}) {
  const buf = await fetchText(url, opts);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * 造一个「面向用户的报错」。
 *
 * @param {string} message 给用户看的中文一句话（会被前端原样渲染）
 * @param {string} [detail] 技术细节，挂到 error.detail，**只进服务端日志**
 */
function feedError(message, detail) {
  const err = new Error(message);
  err.name = 'FeedError';
  if (detail != null && detail !== '') err.detail = String(detail);
  return err;
}

/** 取技术细节（日志用）。没有就返回空串，方便直接拼进日志行。 */
function errorDetail(error) {
  if (!error) return '';
  const d = error.detail;
  return d == null || d === '' ? '' : String(d);
}

/**
 * 把任意 error 转成「适合给用户看的一句话」。
 *
 * 判据是 `/[\u4e00-\u9fa5]/`：Node 内建错误（ENOENT、ECONNRESET、fetch failed）
 * 和 `HTTP 404` 这类我们自己抛的英文串都不含中文 —— 直接糊到用户脸上等于
 * 把内部实现泄露出去，而且用户根本看不懂。含中文的（feedError 造的）才放行。
 */
function userMessage(error, fallback = '数据获取失败，请稍后重试') {
  const raw = error == null ? '' : typeof error === 'string' ? error : String(error.message || '');
  if (!raw) return fallback;
  return /[\u4e00-\u9fa5]/.test(raw) ? raw : fallback;
}

/**
 * 依次试多个 host 取原始字节，第一个拿到非 null 的就返回。
 * 全失败抛 feedError（中文 message + 全部 host 的 detail）。
 */
async function fetchBufferAcrossHosts(hosts, urlOf, opts = {}) {
  let lastErr = null;
  for (const host of hosts || []) {
    try {
      const buffer = await fetchText(urlOf(host), opts);
      if (buffer) return { buffer, host };
    } catch (e) {
      lastErr = e;
    }
  }
  const list = (hosts || []).join(', ');
  throw feedError(
    '上游数据源全部不可用，请稍后重试',
    `all hosts failed: ${list}${lastErr ? `; last: ${lastErr.message || lastErr}` : ''}`,
  );
}

/**
 * 依次试多个 host 取 JSON。与 fetchBufferAcrossHosts 的区别只在「拿到字节后是否解析」，
 * 所以这里复用同一套逐 host 试的骨架：某个 host 回了坏 JSON 就继续试下一个。
 */
async function fetchJsonAcrossHosts(hosts, urlOf, opts = {}) {
  let lastErr = null;
  for (const host of hosts || []) {
    try {
      const payload = await fetchJson(urlOf(host), opts);
      if (payload != null) return { payload, host };
    } catch (e) {
      lastErr = e;
    }
  }
  const list = (hosts || []).join(', ');
  throw feedError(
    '上游数据源全部不可用，请稍后重试',
    `all hosts failed: ${list}${lastErr ? `; last: ${lastErr.message || lastErr}` : ''}`,
  );
}

// ---------------------------------------------------------------------------
// 上游健康度：失败退避 + 连续失败熔断
// ---------------------------------------------------------------------------

/**
 * 冷却期跳过的 detail 标记。
 * 「正在冷却所以没发请求」不是失败：调用方据此不记失败、不重试，
 * 否则冷却期里的每次跳过都会把 fail 计数推高，把冷却越拖越长。
 */
const UPSTREAM_COOLDOWN_DETAIL = 'upstream guard cooldown';

/** 连续失败多少次之后熔断。3 次是「偶发抖动」与「真的挂了」的分界线。 */
const DEFAULT_FAIL_THRESHOLD = 3;
/** 首次熔断的冷却时长。 */
const DEFAULT_COOLDOWN_MS = 60_000;
/** 冷却时长封顶，避免一个长期挂掉的上游被无限期拉长到一个永远不探测的值。 */
const MAX_COOLDOWN_MS = 15 * 60_000;

/**
 * 造一个上游健康度表（每个上游一份，调用方持有）。
 *
 * 语义（对齐 LeekBox emrank.js 的 clist 冷却，但改成通用的 key）：
 *   · 连续失败 < 阈值  → 正常重试（偶发抖动不该放大成故障）
 *   · 连续失败 >= 阈值 → 进入冷却期，期间调用方直接跳过，**不要每轮都去撞**
 *   · 冷却时长随连续失败次数指数增长（60s → 120s → 240s … 封顶 15min）
 *   · 任一次成功立即复位 —— 上游活了就马上恢复，不做「冷却满多久才探一次」的
 *     保守等待，否则一次网络抖动会让这个源缺失十几分钟。
 */
function createUpstreamGuard({
  failThreshold = DEFAULT_FAIL_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxCooldownMs = MAX_COOLDOWN_MS,
} = {}) {
  /** key → { fails: 连续失败次数, downUntil: 冷却到期时刻(0 = 未熔断) } */
  const health = new Map();
  const rec = (key) => {
    let h = health.get(key);
    if (!h) {
      h = { fails: 0, downUntil: 0 };
      health.set(key, h);
    }
    return h;
  };

  return {
    /** 该上游是否正在冷却中。冷却期内调用方应直接跳过，不要发请求。 */
    cooling(key, at = Date.now()) {
      return at < (rec(key).downUntil || 0);
    },
    /** 剩余冷却毫秒，0 表示可用。给 status() 展示用。 */
    cooldownRemainingMs(key, at = Date.now()) {
      return Math.max(0, (rec(key).downUntil || 0) - at);
    },
    /**
     * 记一次失败。
     * @returns {{fails:number, downUntil:number, cooldown:number}} 本次失败后的状态
     */
    fail(key, at = Date.now()) {
      const h = rec(key);
      h.fails += 1;
      let downUntil = h.downUntil || 0;
      let cooldown = 0;
      if (h.fails >= failThreshold) {
        // 每多连续失败一次，冷却翻倍；封顶 maxCooldownMs。
        const extra = h.fails - failThreshold;
        cooldown = Math.min(maxCooldownMs, cooldownMs * 2 ** extra);
        downUntil = at + cooldown;
        h.downUntil = downUntil;
      }
      return { fails: h.fails, downUntil, cooldown };
    },
    /** 记一次成功：立即复位。只要拿到过真数据，这个上游就是活的。 */
    ok(key) {
      const h = rec(key);
      h.fails = 0;
      h.downUntil = 0;
    },
    /** 只读快照，给 status() 用（前端只看得到「哪个上游在 cooling、还剩多久」）。 */
    snapshot(at = Date.now()) {
      const out = {};
      for (const [k, h] of health) {
        out[k] = {
          fails: h.fails,
          downUntil: h.downUntil || 0,
          cooling: at < (h.downUntil || 0),
          cooldownRemainingMs: Math.max(0, (h.downUntil || 0) - at),
        };
      }
      return out;
    },
  };
}

module.exports = {
  DEFAULT_UA,
  fetchText,
  decodeGbk,
  fetchJson,
  feedError,
  errorDetail,
  userMessage,
  fetchBufferAcrossHosts,
  fetchJsonAcrossHosts,
  UPSTREAM_COOLDOWN_DETAIL,
  DEFAULT_FAIL_THRESHOLD,
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  createUpstreamGuard,
};
