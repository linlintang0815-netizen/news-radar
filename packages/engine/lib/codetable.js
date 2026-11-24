'use strict';

/**
 * 多市场代码表：加载 resources/codetable/*.json，并提供
 * 「代码 / 名称 / 拼音首字母」零依赖搜索。
 *
 * 搜索打分与 StockWidget 的 core/watchlist.py 保持一致（Apache-2.0，见
 * resources/codetable/README.md）：精确 120 / key 前缀 110 / code 前缀 105 /
 * key 包含 95 / 名称前缀 90 / 名称包含 80 / abbr 前缀 75 / abbr 包含 65 /
 * py 前缀 60 / py 包含 50。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;

// StockWidget constants.CODE_LIST_FILES，顺序固定（先 A 股，再港美中全局）
const CODE_LIST_FILES = Object.freeze([
  'stock_sh.json',
  'stock_sz.json',
  'stock_bj.json',
  'fund_cn.json',
  'stock_hk.json',
  'stock_us.json',
  'index_cn.json',
  'index_global.json',
  'futures_sh.json',
]);

const RECORD_FIELDS = Object.freeze(['key', 'code', 'name', 'compact_name', 'py', 'abbr', 'name_en', 'compact_name_en']);

let records = [];
let byKey = new Map();
let loaded = false;

function normalizeText(value) {
  return String(value == null ? '' : value).normalize('NFKC').toLowerCase();
}

function compactName(value) {
  return normalizeText(value).replace(/[\s\-_]/g, '');
}

function makeRecord(key, entry) {
  const market = String(entry.market || '').toLowerCase();
  const code = String(entry.code == null ? '' : entry.code);
  const name = String(entry.name || '');
  const nameEn = String(entry.name_en || '');
  const record = {
    key,
    code,
    market,
    type: String(entry.type || ''),
    name,
    name_en: nameEn,
    py: String(entry.py || ''),
    abbr: String(entry.abbr || ''),
  };
  return {
    record,
    fields: {
      key: normalizeText(key),
      code: normalizeText(code),
      name: normalizeText(name),
      compact_name: compactName(name),
      py: normalizeText(record.py),
      abbr: normalizeText(record.abbr),
      name_en: normalizeText(nameEn),
      compact_name_en: compactName(nameEn),
    },
  };
}

function load() {
  if (loaded) return { count: records.length };
  const dir = (process.env.NR_CODETABLE_DIR || path.join(__dirname, '..', 'resources', 'codetable'));
  const all = [];
  const problems = [];
  for (const file of CODE_LIST_FILES) {
    const full = path.join(dir, file);
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      problems.push(`${file}: ${err.message}`);
      continue;
    }
    const codes = payload && payload.codes;
    if (!codes || typeof codes !== 'object') {
      problems.push(`${file}: 缺少 codes 字段`);
      continue;
    }
    for (const [key, entry] of Object.entries(codes)) {
      if (!entry || typeof entry !== 'object') continue;
      const { record, fields } = makeRecord(key, entry);
      all.push({ record, fields });
    }
  }

  const map = new Map();
  const deduped = [];
  for (const item of all) {
    if (map.has(item.record.key)) continue; // 键唯一，后加载的忽略
    map.set(item.record.key, item.record);
    deduped.push(item);
  }

  records = deduped; // 保留 { record, fields }，搜索要用 fields 做打分
  byKey = map;
  loaded = true;
  return { count: records.length, problems };
}

function lookup(keys) {
  load();
  const out = new Map();
  for (const key of Array.isArray(keys) ? keys : []) {
    const rec = byKey.get(key);
    if (rec) out.set(key, rec);
  }
  return out;
}

function getRecords() {
  load();
  return records;
}

/** 数字查询补零变体：600 -> 600000 / 000600，便于用简短数字搜代码 */
function queryVariants(query) {
  const variants = new Set();
  const text = normalizeText(query);
  if (text) variants.add(text);
  const digits = text.replace(/[^0-9]/g, '');
  if (digits) {
    variants.add(digits);
    if (digits.length <= 6) variants.add(digits.padStart(6, '0'));
    if (digits.length <= 5) variants.add(digits.padStart(5, '0'));
  }
  return [...variants];
}

function scoreVariant(fields, variant) {
  if (!variant) return 0;
  if (variant === fields.key) return 120;
  if (fields.key.startsWith(variant)) return 110;
  if (fields.code.startsWith(variant)) return 105;
  if (fields.key.includes(variant)) return 95;
  if (fields.name.startsWith(variant)) return 90;
  if (fields.name.includes(variant)) return 80;
  if (fields.abbr.startsWith(variant)) return 75;
  if (fields.abbr.includes(variant)) return 65;
  if (fields.py.startsWith(variant)) return 60;
  if (fields.py.includes(variant)) return 50;
  // 英文名与去空格名称作为兜底，分数更低
  if (fields.compact_name.startsWith(variant)) return 45;
  if (fields.compact_name.includes(variant)) return 40;
  if (fields.name_en.startsWith(variant)) return 35;
  if (fields.name_en.includes(variant)) return 30;
  if (fields.compact_name_en.startsWith(variant)) return 25;
  if (fields.compact_name_en.includes(variant)) return 20;
  return 0;
}

function scoreItem(item, variants) {
  let best = 0;
  for (const variant of variants) {
    const s = scoreVariant(item.fields, variant);
    if (s > best) best = s;
    if (best >= 120) break;
  }
  return best;
}

/**
 * 搜索代码表。
 * @param {string} query 代码 / 名称 / 拼音首字母 / 数字
 * @param {number} limit 最多返回条数
 * @returns {{items: Array, total: number}}
 */
function search(query, limit = 50) {
  load();
  const variants = queryVariants(query);
  if (!variants.length) return { items: [], total: 0 };
  const max = Number.isFinite(limit) ? Math.max(1, Math.min(500, limit)) : 50;

  const hits = [];
  for (const item of records) {
    const score = scoreItem(item, variants);
    if (score > 0) hits.push({ item, score });
  }
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.record.market !== b.item.record.market) {
      return marketOrder(a.item.record.market) - marketOrder(b.item.record.market);
    }
    return a.item.record.key < b.item.record.key ? -1 : a.item.record.key > b.item.record.key ? 1 : 0;
  });

  const total = hits.length;
  const items = hits.slice(0, max).map((h) => h.item.record);
  return { items, total };
}

function marketOrder(market) {
  const order = { sh: 0, sz: 1, bj: 2, fund: 3, hk: 4, us: 5, gb: 6 };
  return order[market] == null ? 9 : order[market];
}

module.exports = {
  CODE_LIST_FILES,
  RECORD_FIELDS,
  load,
  lookup,
  search,
  getRecords,
  normalizeText,
  queryVariants,
};
