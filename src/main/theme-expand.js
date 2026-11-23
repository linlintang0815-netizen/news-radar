'use strict';

/**
 * 板块共现扩池 —— 端侧化第 ⑤ 阶段（纯函数，不碰 IO）。
 *
 * 从只读参考 `_nr-core-ref/core/themes.js` 的 `computeBoardExtras()` 逐行搬来，
 * 算法一字未改，只做了两处**端侧适配**（都写在这里，便于和参考对照）：
 *
 *  1. 分类字段：线上用 `boards` 的 `category === 'concept_list_area'` 排除地区板块；
 *     端侧 `sector-boards.json` 没有 `category`，只有 `kind`
 *     （industry / concept / style / area）。所以这里改成按 `kind` 排除
 *     `style`（风格，如「周期股」「大盘股」）与 `area`（地区）。
 *     两个字段都认：`kind` 优先，`category` 兜底，避免以后换数据源又漏过滤。
 *
 *  2. 入参形状：线上 `boards` 是 `Map`；端侧 `sector-cache.readBoards()` 返回
 *     `rows` 数组。这里两种都收（数组 → Map），调用方不必先转换。
 *
 * 为什么需要扩池：手工清单只有 386 行（去重 374 只），单个题材常常只有 6~14 只票，
 * 「题材排行」按这么小的池子算均价没有意义。端侧已经有 12.4 万行板块成分股
 * （`sector-members.json`），用「种子共现」把同板块的票并进来。
 *
 * 线上实测（参考注释）：38 个题材 406 只 → 2,384 只，median 68 / max 239，约 33/38 正确。
 */

const { THEMES } = require('./theme-themes');

/**
 * 全市场标签 / 风格指数 / 地区板块：不是产业题材，不能当成员池。
 * 与参考 `BOARD_BLACKLIST_RE` 逐字一致。
 * 注意不能一刀切「概念」——「PCB概念」「Sora概念」都是有效题材名。
 */
const BOARD_BLACKLIST_RE = /茅指数|宁组合|中证\d|上证\d|深证\d|创业板指|创业板综|沪深\d|科创\d|北证\d|融资融券|深股通|沪股通|富时|罗素|标准普尔|标普|MSCI|明晟|机构重仓|基金重仓|QFII|社保重仓|券商重仓|参股银行|预亏预减|预盈预增|AB股|AH股|B股|GDR|转债标的|次新股|百元股|低价股|破净股|注册制|退市|股权转让|并购重组|国企改革|央企改革|中字头|高送转|年报预增|中报预增|季报预增|举牌|增持回购|龙虎榜|涨停|跌停|标准券|道琼斯|纳斯达克|恒生|日经|全球|国家|政府|央企|国企|民企|参股|控股/;

/** 线上地区板块的分类名（参考里的 `BOARD_AREA_CATEGORY`），端侧没有，留作兜底。 */
const BOARD_AREA_CATEGORY = 'concept_list_area';

/** 端侧 `sector-boards.json` 的 `kind`：风格 / 地区不是产业题材。 */
const EXCLUDED_BOARD_KINDS = new Set(['style', 'area']);

/** 把一个名字切成「词」：括号里的别名、CJK 连续段、拉丁/数字段。 */
function nameWords(raw) {
  const s = String(raw || '').trim();
  const words = [];
  const paren = /[（(]([^（）()]{1,24})[）)]/g;
  const stripped = s.replace(paren, (all, inner) => {
    words.push(inner);
    return ' ';
  });
  for (const run of stripped.match(/[A-Za-z0-9]+|[一-龥]+/g) || []) words.push(run);
  return words.filter(Boolean);
}

/**
 * 名字 → 比对 token 集合：整词 + CJK 2~4 字滑窗 n-gram。
 * 拉丁词只留整词（不切 2 字母碎片，否则「CP」「PO」会乱配）。
 */
function nameGrams(raw) {
  const out = new Set();
  for (const w of nameWords(raw)) {
    const s = String(w || '').toLowerCase();
    if (s.length < 2) continue;
    out.add(s);
    if (/^[a-z0-9]+$/.test(s)) continue;
    for (let len = 2; len <= Math.min(4, s.length); len++) {
      for (let i = 0; i + len <= s.length; i++) out.add(s.slice(i, i + len));
    }
  }
  return out;
}

/** 题材侧的 token 集合：题材名按「/」分段 + 全部强关键词。 */
function themeGrams(t) {
  const out = new Set();
  for (const seg of String(t.name || '').split('/')) for (const g of nameGrams(seg)) out.add(g);
  for (const k of t.keys || []) for (const g of nameGrams(k)) out.add(g);
  return out;
}

/** 板块名与题材 token 集合是否有 ≥2 字符的公共 token。 */
function sharesName(themeSet, boardName) {
  for (const g of nameGrams(boardName)) if (themeSet.has(g)) return true;
  return false;
}

const round4 = (x) => Math.round((Number(x) || 0) * 10000) / 10000;

/** 剥掉 sh/sz/bj 前缀并校验 6 位数字；不合法返回 null。 */
function normalizeCode(raw) {
  const code = String(raw == null ? '' : raw).trim().replace(/^[a-z]{2}/i, '');
  return /^\d{6}$/.test(code) ? code : null;
}

/**
 * 6 位裸代码 → 交易所。用于给手工清单的裸代码补 `market`（行情源要它拼标签）。
 *   sh：60 / 68 / 900（科创板、CDR）
 *   sz：00 / 30 / 200（主板、创业板、B 股）
 *   bj：83x / 87x / 88x / 43x / 920（北交所）
 * 认不出返回 null（调用方必须当「不支持」处理，不能瞎猜）。
 */
function marketOf(code) {
  const c = normalizeCode(code);
  if (!c) return null;
  if (/^(60|68|900)/.test(c)) return 'sh';
  if (/^(00|30|200)/.test(c)) return 'sz';
  if (/^(43|83|87|88|920)/.test(c)) return 'bj';
  return null;
}

/** boards 入参统一成 Map<boardId, {name, kind, category, size}>。 */
function toBoardMap(boards) {
  const map = new Map();
  if (!boards) return map;
  if (boards instanceof Map) {
    for (const [id, b] of boards) if (b) map.set(String(id), b);
    return map;
  }
  if (Array.isArray(boards)) {
    for (const b of boards) {
      if (!b || b.sectorId == null) continue;
      map.set(String(b.sectorId), b);
    }
  }
  return map;
}

/**
 * 种子共现扩池（纯函数，不碰 IO）。
 *
 * @param {{ members: Record<string, Record<string, string>>, boards: Map|Array, opts?: object }} arg
 *   members：boardId → { "sz300008": "天海防务", … }（代码带 sh/sz/bj 前缀，必须剥掉）。
 *   boards ：boardId → { name, kind, category } 或 sector-boards.json 的 rows 数组。
 * @param {object} [opts]
 *   maxSize(800) / minHit(3) / minPurity(0.02) / maxCount(2)
 * @returns {{ extras: Map<string, Array>, sources: Map<string, Array>, stats: object }}
 *   extras：themeId → 选中板块的成分股（**不含种子**，种子由 buildThemePools 合入）
 *   sources：themeId → [{boardId, boardName, hit, size, purity, coverage, f1}]
 */
function computeBoardExtras({ members, boards, opts = {} } = {}) {
  const maxSize = Number.isFinite(opts.maxSize) ? opts.maxSize : 800;
  const minHit = Number.isFinite(opts.minHit) ? opts.minHit : 3;
  const minPurity = Number.isFinite(opts.minPurity) ? opts.minPurity : 0.02;
  const maxCount = Number.isFinite(opts.maxCount) ? opts.maxCount : 2;
  const boardMap = toBoardMap(boards);

  // 1) 代码（剥前缀）→ 所属板块。先做板块级过滤：名字黑名单 / 风格·地区 / 成员数上限。
  const byCode = new Map();
  for (const [boardId, list] of Object.entries(members || {})) {
    const b = boardMap.get(String(boardId));
    if (!b) continue;
    const name = String(b.name || '').trim();
    if (!name) continue;
    // 端侧适配：kind 优先，category 兜底。
    const kind = String(b.kind || '').trim().toLowerCase();
    const category = String(b.category || '').trim();
    if (EXCLUDED_BOARD_KINDS.has(kind)) continue;
    if (!kind && category === BOARD_AREA_CATEGORY) continue;
    if (BOARD_BLACKLIST_RE.test(name)) continue;
    const rows = list && typeof list === 'object' ? Object.entries(list) : [];
    const size = rows.length;
    if (!size || size > maxSize) continue;
    for (const [rawCode, nm] of rows) {
      const code = normalizeCode(rawCode);
      if (!code) continue;
      let arr = byCode.get(code);
      if (!arr) {
        arr = [];
        byCode.set(code, arr);
      }
      arr.push({ boardId: String(boardId), name, size });
    }
  }

  const extras = new Map();
  const sources = new Map();
  const skipped = [];
  let boardPicks = 0;

  for (const t of THEMES) {
    const seeds = (t.stocks || []).map(([, c]) => normalizeCode(c)).filter(Boolean);
    if (!seeds.length) {
      skipped.push({ id: t.id, name: t.name, reason: 'no-seeds' });
      continue;
    }
    const seedSet = new Set(seeds);
    const tGrams = themeGrams(t);
    const cand = new Map();
    for (const code of seeds) {
      for (const b of byCode.get(code) || []) {
        let c = cand.get(b.boardId);
        if (!c) {
          c = { boardId: b.boardId, boardName: b.name, size: b.size, hit: 0 };
          cand.set(b.boardId, c);
        }
        c.hit += 1;
      }
    }
    const ranked = [];
    for (const c of cand.values()) {
      if (c.hit < minHit) continue;
      const purity = c.hit / c.size;
      if (purity < minPurity) continue;
      if (!sharesName(tGrams, c.boardName)) continue;
      const coverage = c.hit / seeds.length;
      const f1 = purity + coverage > 0 ? (2 * purity * coverage) / (purity + coverage) : 0;
      ranked.push({
        boardId: c.boardId,
        boardName: c.boardName,
        hit: c.hit,
        size: c.size,
        purity: round4(purity),
        coverage: round4(coverage),
        f1: round4(f1),
      });
    }
    ranked.sort((a, b) => b.f1 - a.f1 || b.hit - a.hit || String(a.boardName).localeCompare(String(b.boardName)));
    const picked = ranked.slice(0, maxCount);
    if (!picked.length) {
      skipped.push({ id: t.id, name: t.name, reason: 'no-board' });
      continue;
    }
    // 池子 = 种子 ∪ 选中板块的成分股（去重，种子优先）。
    const list = [];
    const seen = new Set(seedSet);
    for (const p of picked) {
      for (const [rawCode, nm] of Object.entries((members || {})[p.boardId] || {})) {
        const code = normalizeCode(rawCode);
        if (!code || seen.has(code)) continue;
        seen.add(code);
        list.push({ name: nm || code, code, origin: 'board', boardId: p.boardId, boardName: p.boardName });
      }
    }
    if (!list.length) {
      skipped.push({ id: t.id, name: t.name, reason: 'empty-pool' });
      continue;
    }
    extras.set(t.id, list);
    sources.set(t.id, picked);
    boardPicks += picked.length;
  }

  // 全市场去重池子大小（跨题材去重）：种子 + 扩展成员。
  const pool = new Set();
  for (const t of THEMES) for (const [, c] of t.stocks || []) pool.add(String(c));
  for (const list of extras.values()) for (const s of list) pool.add(s.code);

  return {
    extras,
    sources,
    stats: {
      themes: THEMES.length,
      matched: sources.size,
      boards: boardPicks,
      pool: pool.size,
      skipped,
    },
  };
}

/**
 * 把扩池结果合成「题材 → 完整成分池」：种子在前（origin:'static'），扩展成员在后。
 *
 * 为什么种子要显式进池：`computeBoardExtras()` 为了和线上接口一致只返回扩展成员，
 * 但排行要按全池算均价，种子必须算进去（线上 allThemes() 也是这么合的）。
 *
 * @param {{themes?: Array, extras?: Map, sources?: Map}} [arg]
 * @returns {{ pools: Map<string, Array>, sources: Map<string, Array>, skipped: Array, stats: object }}
 *   stats.pool = 跨题材去重只数；stats.matched = 拿到板块的题材数；
 *   stats.seedCodes = 手工清单去重只数。
 */
function buildThemePools({ themes = THEMES, extras, sources } = {}) {
  const ext = extras instanceof Map ? extras : new Map();
  const src = sources instanceof Map ? sources : new Map();
  const skipped = [];
  const pools = new Map();
  const allCodes = new Set();
  let seedCodes = 0;

  for (const t of themes) {
    const list = [];
    const seen = new Set();
    for (const [nm, rawCode] of t.stocks || []) {
      const code = normalizeCode(rawCode);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      list.push({ name: nm || code, code, origin: 'static' });
      allCodes.add(code);
      seedCodes += 1;
    }
    for (const s of ext.get(t.id) || []) {
      const code = normalizeCode(s.code);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      list.push({
        name: s.name || code,
        code,
        origin: 'board',
        boardId: s.boardId || null,
        boardName: s.boardName || null,
      });
      allCodes.add(code);
    }
    pools.set(t.id, list);
    if (!src.has(t.id)) skipped.push({ id: t.id, name: t.name, reason: 'expand-skipped' });
  }

  return {
    pools,
    sources: src,
    skipped,
    stats: {
      themes: themes.length,
      matched: src.size,
      boards: [...src.values()].reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0),
      pool: allCodes.size,
      seedCodes,
      skipped: skipped.length,
    },
  };
}

module.exports = {
  BOARD_BLACKLIST_RE,
  BOARD_AREA_CATEGORY,
  EXCLUDED_BOARD_KINDS,
  nameWords,
  nameGrams,
  themeGrams,
  sharesName,
  round4,
  normalizeCode,
  marketOf,
  toBoardMap,
  computeBoardExtras,
  buildThemePools,
};
