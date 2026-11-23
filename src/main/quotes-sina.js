'use strict';

/**
 * 新浪行情源（备用）：https://hq.sinajs.cn/list=<labels>
 *
 * 解析逻辑移植自 StockWidget 的 stockwidget/data/quotes.py（Apache-2.0，
 * 见 resources/codetable/README.md）。与 StockWidget 的差异：
 * - 数值一律用 null 表示缺失（StockWidget 用 0），遵守「不要返回假的 0」；
 * - 输出与腾讯源统一的 schema。
 *
 * 批量上限 120 个标签。
 */

const SINA_HEADERS = Object.freeze({
  Referer: 'https://finance.sina.com.cn',
  'User-Agent': 'Mozilla/5.0',
});
const HOST = 'https://hq.sinajs.cn/list=';
const BATCH = 120;
const TIMEOUT_MS = 3000;

function num(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (text === '' || text === '-' || text === '--') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** 统一代码 -> 新浪标签 */
function sinaLabel(entry) {
  const market = String(entry.market || '').toLowerCase();
  const type = String(entry.type || '');
  const code = String(entry.code == null ? '' : entry.code).trim();
  if (!code) return null;

  if (type === '期') return 'nf_' + code.toUpperCase();
  if (type === '指') {
    if (market === 'sh' || market === 'sz' || market === 'bj') return market + code;
    return 'b_' + code.toUpperCase(); // 全球指数
  }
  if (market === 'hk') return 'rt_hk' + code;
  if (market === 'us') return 'gb_' + code.toLowerCase();
  if (market === 'gb') return 'b_' + code.toUpperCase();
  if (market === 'sh' || market === 'sz' || market === 'bj') return market + code;
  return null;
}

function baseQuote(entry) {
  return {
    key: entry.key,
    code: entry.code,
    market: String(entry.market || '').toLowerCase(),
    type: String(entry.type || ''),
    name: entry.name || null,
    price: null,
    prevClose: null,
    open: null,
    high: null,
    low: null,
    change: null,
    changePct: null,
    volume: null,
    volumeUnit: '',
    amount: null,
    amountUnit: '',
    currency: 'CNY',
    time: null,
    source: 'sina',
  };
}

function joinTime(dateRaw, timeRaw) {
  const d = String(dateRaw == null ? '' : dateRaw).trim().replace(/\//g, '-');
  const t = String(timeRaw == null ? '' : timeRaw).trim();
  if (d && t) return `${d} ${t}`;
  return d || t || null;
}

/** A股 / 境内基金 / 境内指数：0名称 1今开 2昨收 3最新 4最高 5最低 6买一 7卖一 8量 9额 30日期 31时间 */
function parseA(entry, f) {
  const q = baseQuote(entry);
  const isIndex = String(entry.type || '') === '指';
  q.name = f[0] || entry.name || null;
  q.open = num(f[1]);
  q.prevClose = num(f[2]);
  q.price = num(f[3]);
  q.high = num(f[4]);
  q.low = num(f[5]);
  if (f[2] != null && f[3] != null) {
    q.change = Math.round((Number(f[3]) - Number(f[2])) * 10000) / 10000;
  }
  if (Number(f[2]) > 0 && f[3] != null) {
    q.changePct = Math.round((Number(f[3]) / Number(f[2]) - 1) * 1000000) / 10000;
  }
  // 新浪 A 股成交量单位是「股」，仓库统一用「手」（腾讯口径）
  const rawVolume = num(f[8]);
  q.volume = rawVolume == null ? null : isIndex ? rawVolume : Math.round((rawVolume / 100) * 100) / 100;
  q.volumeUnit = '手';
  const rawAmount = num(f[9]);
  q.amount = rawAmount == null ? null : Math.round((rawAmount / 10000) * 100) / 100;
  q.amountUnit = '万';
  q.currency = 'CNY';
  q.time = joinTime(f[30], f[31]);
  return q;
}

/** 港股：0英名 1中名 2开 3昨收 4高 5低 6最新 7涨跌 8涨幅 9买 10卖 11额 12量 17日期 18时间 */
function parseHk(entry, f) {
  const q = baseQuote(entry);
  q.name = f[1] || f[0] || entry.name || null;
  q.open = num(f[2]);
  q.prevClose = num(f[3]);
  q.high = num(f[4]);
  q.low = num(f[5]);
  q.price = num(f[6]);
  q.change = num(f[7]);
  q.changePct = num(f[8]);
  q.amount = num(f[11]);
  q.amountUnit = '';
  q.volume = num(f[12]);
  q.volumeUnit = '股';
  q.currency = 'HKD';
  q.time = joinTime(f[17], f[18]);
  return q;
}

/** 美股：0名称 1最新 2涨幅 3时间 4涨跌 5开 6高 7低 10量 26昨收 30额 */
function parseUs(entry, f) {
  const q = baseQuote(entry);
  q.name = f[0] || entry.name || null;
  q.price = num(f[1]);
  q.changePct = num(f[2]);
  q.change = num(f[4]);
  q.open = num(f[5]);
  q.high = num(f[6]);
  q.low = num(f[7]);
  q.volume = num(f[10]);
  q.volumeUnit = '股';
  q.prevClose = num(f[26]);
  q.amount = num(f[30]);
  q.amountUnit = '';
  q.currency = 'USD';
  q.time = String(f[3] == null ? '' : f[3]).trim() || null;
  return q;
}

/** 全球指数：0名称 1最新 2涨跌 3涨幅 4时间 6日期 8开 9昨收 10高 11低 */
function parseGlobal(entry, f) {
  const q = baseQuote(entry);
  q.name = f[0] || entry.name || null;
  q.price = num(f[1]);
  q.change = num(f[2]);
  q.changePct = num(f[3]);
  q.open = num(f[8]);
  q.prevClose = num(f[9]);
  q.high = num(f[10]);
  q.low = num(f[11]);
  q.currency = 'USD';
  q.time = joinTime(f[6], f[4]) || (String(f[5] || '').trim() || null);
  return q;
}

/** 期货：0名称 1时间HHMMSS 2开 3高 4低 5买 6卖 7最新 8结算 9昨收 10昨结算 14量 17日期 */
function parseFutures(entry, f) {
  const q = baseQuote(entry);
  q.name = f[0] || entry.name || null;
  q.open = num(f[2]);
  q.high = num(f[3]);
  q.low = num(f[4]);
  q.price = num(f[7]);
  q.prevClose = num(f[9]);
  q.volume = num(f[14]);
  q.volumeUnit = '手';
  q.currency = 'CNY';
  const hm = String(f[1] || '').trim();
  const hhmmss = hm.length >= 6 ? `${hm.slice(0, 2)}:${hm.slice(2, 4)}:${hm.slice(4, 6)}` : hm;
  q.time = joinTime(f[17], hhmmss);
  return q;
}

function parseOne(entry, payload) {
  const f = String(payload || '').split(',');
  const type = String(entry.type || '');
  const market = String(entry.market || '').toLowerCase();
  if (!f.length || (f.length === 1 && f[0] === '')) return null;
  if (type === '港') return parseHk(entry, f);
  if (type === '美') return parseUs(entry, f);
  if (type === '期') return parseFutures(entry, f);
  if (type === '指') {
    if (market === 'sh' || market === 'sz' || market === 'bj') return parseA(entry, f);
    return parseGlobal(entry, f);
  }
  return parseA(entry, f);
}

function parseResponse(text) {
  const out = new Map();
  if (!text) return out;
  const re = /var hq_str_([A-Za-z0-9_]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.set(m[1], m[2]);
  }
  return out;
}

function errorMessage(err) {
  if (!err) return '未知错误';
  if (err.name === 'TimeoutError' || String(err.message || '').includes('timeout')) return '请求超时';
  return String(err.message || err);
}

async function fetchSina(entries, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const list = (entries || []).filter((e) => sinaLabel(e) != null);
  const quotes = [];
  const missing = [];
  let lastError = null;

  for (let i = 0; i < list.length; i += BATCH) {
    const batch = list.slice(i, i + BATCH);
    const labels = batch.map(sinaLabel);
    let text = null;
    try {
      // 新浪不接受被 encodeURIComponent 编码过的逗号（%2C 会返回空），标签本身只含 [A-Za-z0-9_.]
      const res = await fetch(HOST + labels.join(','), {
        headers: SINA_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      // 新浪同为 GBK
      const decoder = new TextDecoder('gbk');
      text = decoder.decode(buffer);
    } catch (err) {
      lastError = err;
      text = null;
    }
    if (!text) continue;

    const payloads = parseResponse(text);
    for (const entry of batch) {
      const payload = payloads.get(sinaLabel(entry));
      if (payload == null || payload === '') {
        missing.push(entry.key);
        continue;
      }
      const quote = parseOne(entry, payload);
      if (quote) quotes.push(quote);
      else missing.push(entry.key);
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
        ? `新浪：${errorMessage(lastError)}`
        : '新浪：未返回有效行情',
  };
}

module.exports = {
  SINA_HEADERS,
  BATCH,
  TIMEOUT_MS,
  num,
  sinaLabel,
  parseResponse,
  parseOne,
  fetchSina,
  errorMessage,
};
