'use strict';

/**
 * 腾讯行情源（主用）：https://qt.gtimg.cn/q=sh600000,sz000001,...
 *
 * 要点（与仓库 core/quotes.js 一致）：
 * - 返回是 GBK/GB18030，必须先取 ArrayBuffer 再用 TextDecoder('gbk') 解码，否则乱码；
 * - 必须带 User-Agent 与 Referer；
 * - 单批最多 40 个代码，请求间隔 ≤ 1 req/s；
 * - 缺失字段一律 null，绝不写假的 0。
 *
 * 腾讯不支持：国内期货、全球指数（道指/标普/日经等）。这两种走新浪备用源。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HOSTS = Object.freeze(['https://qt.gtimg.cn', 'https://sqt.gtimg.cn', 'https://web.sqt.gtimg.cn']);
const BATCH = 40;
const TIMEOUT_MS = 4000;

let cachedDecoder = null;
function decodeGbk(buffer) {
  if (!cachedDecoder) {
    try {
      cachedDecoder = new TextDecoder('gbk');
    } catch (_) {
      cachedDecoder = new TextDecoder('gb18030');
    }
  }
  return cachedDecoder.decode(buffer);
}

/** 空串 / 非有限数值 -> null。这是硬规则：缺失就是 null，不写假的 0。 */
function num(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (text === '' || text === '-' || text === '--') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function normalizeTime(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (compact) {
    const [, y, mo, d, h, mi, s] = compact;
    return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  }
  // 2026/11/23 11:05:41 -> 2026-11-23 11:05:41
  return text.replace(/\//g, '-');
}

/** 统一代码 -> 腾讯标签。返回 null 表示腾讯不支持，应交给新浪。 */
function tencentLabel(entry) {
  const market = String(entry.market || '').toLowerCase();
  const type = String(entry.type || '');
  const code = String(entry.code == null ? '' : entry.code).trim();
  if (!code) return null;

  if (type === '期') return null; // 期货：腾讯无数据
  if (type === '指') {
    // 境内指数腾讯支持；全球指数（market=gb/us/hk 的 type=指）不支持
    if (market === 'sh' || market === 'sz' || market === 'bj') return market + code;
    return null;
  }
  if (market === 'sh' || market === 'sz' || market === 'bj') return market + code;
  if (market === 'hk') return 'hk' + code;
  if (market === 'us') return 'us' + code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return null;
}

function isTencentSupported(entry) {
  return tencentLabel(entry) != null;
}

/** 解析整段响应：label(小写) -> 原始 payload 字符串 */
function parsePayload(text) {
  const out = new Map();
  if (!text) return out;
  const re = /v_([A-Za-z]{2})([A-Za-z0-9_.]{1,24})="([^"]*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const label = (m[1] + m[2]).toLowerCase();
    out.set(label, m[3]);
  }
  return out;
}

function buildQuote(entry, fields) {
  const market = String(entry.market || '').toLowerCase();
  const cn = market === 'sh' || market === 'sz' || market === 'bj';
  const at = (i) => num(fields[i]);
  // 五档：f[9..18] 买（价、量交替），f[19..28] 卖（价、量交替）。
  // f[51] 均价只对 A 股可靠，港/美同一位置是别的指标，渲染层会自行用额/量兜底。
  return {
    key: entry.key,
    code: entry.code,
    market,
    type: String(entry.type || ''),
    name: fields[1] ? String(fields[1]) : entry.name || null,
    price: num(fields[3]),
    prevClose: num(fields[4]),
    open: num(fields[5]),
    high: num(fields[33]),
    low: num(fields[34]),
    change: num(fields[31]),
    changePct: num(fields[32]),
    volume: num(fields[6]),
    volumeUnit: cn ? '手' : '股',
    amount: num(fields[37]),
    amountUnit: cn ? '万' : '',
    currency: cn ? 'CNY' : market === 'hk' ? 'HKD' : 'USD',
    time: normalizeTime(fields[30]),
    source: 'tencent',
    // ------------------------------------------------ StockWidget 对齐新增字段
    avgPrice: at(51),
    volumeRatio: at(49), // 注意：规范里写的 f[50] 实测是「委差」，量比在 f[49]
    turnoverRate: at(38),
    fiveLevels: {
      buyPrice: [at(9), at(11), at(13), at(15), at(17)],
      buyVol: [at(10), at(12), at(14), at(16), at(18)],
      sellPrice: [at(19), at(21), at(23), at(25), at(27)],
      sellVol: [at(20), at(22), at(24), at(26), at(28)],
    },
  };
}

function errorMessage(err) {
  if (!err) return '未知错误';
  if (err.name === 'TimeoutError' || String(err.message || '').includes('timeout')) return '请求超时';
  return String(err.message || err);
}

/**
 * 拉取一批 entry 的腾讯行情。
 * @returns {{ok: boolean, quotes: Array, missing: string[], error: string|null}}
 */
async function fetchTencent(entries, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const list = (entries || []).filter(isTencentSupported);
  const quotes = [];
  const missing = [];
  let lastError = null;

  for (let i = 0; i < list.length; i += BATCH) {
    const batch = list.slice(i, i + BATCH);
    const labels = batch.map(tencentLabel);
    let text = null;
    for (const host of HOSTS) {
      try {
        const res = await fetch(`${host}/q=${labels.join(',')}`, {
          headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = await res.arrayBuffer();
        const decoded = decodeGbk(buffer);
        if (decoded && decoded.trim()) {
          text = decoded;
          break;
        }
      } catch (err) {
        lastError = err;
        text = null;
      }
    }
    if (!text) {
      // 整批请求失败也必须把这批 key 交给新浪兜底；否则腾讯一挂，
      // 本来支持新浪的 A 股会直接变成「缺行情」而不是走备用源。
      for (const entry of batch) missing.push(entry.key);
      continue;
    }

    const payloads = parsePayload(text);
    for (const entry of batch) {
      const label = tencentLabel(entry).toLowerCase();
      const payload = payloads.get(label);
      if (payload == null) {
        missing.push(entry.key);
        continue;
      }
      const fields = payload.split('~');
      if (fields.length < 35 || !fields[1]) {
        missing.push(entry.key);
        continue;
      }
      quotes.push(buildQuote(entry, fields));
    }
  }

  const ok = quotes.length > 0;
  return {
    ok,
    quotes,
    missing,
    error: ok
      ? null
      : lastError
        ? `腾讯：${errorMessage(lastError)}`
        : '腾讯：未返回有效行情',
  };
}

module.exports = {
  UA,
  HOSTS,
  BATCH,
  TIMEOUT_MS,
  decodeGbk,
  num,
  normalizeTime,
  tencentLabel,
  isTencentSupported,
  parsePayload,
  buildQuote,
  fetchTencent,
  errorMessage,
};
