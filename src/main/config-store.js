'use strict';

/**
 * 本地配置持久化：%APPDATA%/news-radar-desktop/config.json
 *
 * 写入用「临时文件 + rename」原子替换，避免写一半被杀掉留下坏 JSON。
 * 配置结构见 DEFAULTS；缺字段自动补默认值。
 *
 * 版本 8：新增 ai（AI 汇总的 baseURL / model / temperature / timeoutMs / auto）。
 *         API Key 刻意不进 config —— 该文件会被 config:get 广播给所有窗口，
 *         Key 只存 userData/secrets.json 的 AI_API_KEY（可用 safeStorage 加密）。
 * 版本 7：新增 theme（浅色系 + 蓝/绿/橙/紫强调色）；面板底色默认改浅色。
 *         旧版遗留的 75% 黑 panelBg 自动迁移为浅色，用户自定义的颜色保留。
 * 版本 6：新增 visibleCodes —— 浮窗逐只显示/隐藏（对齐 StockWidget 的 checked）。
 *         语义见 DEFAULTS.visibleCodes 注释与 sanitizeVisibleCodes()。
 * 版本 5：浮窗对齐 StockWidget —— columns 扩成 10 个指标（新增 委比/均值/量比/
 *         买一卖一），新增 floatMaxRows / floatPaging / floatPageInterval、
 *         sortKey / sortDescending。旧版布尔键语义不再需要（列即有序列表）。
 * 版本 4：浮窗默认字号 12 → 11px（用户反馈浮窗占用空间太大，参考 StockWidget）。
 * 版本 3：UI 对齐 StockWidget —— 面板底色 panelBg、整窗透明度默认 0.90、
 *         unicolor / grid / marketTag 开关、字号 fontSize。
 * 版本 2：新增 columns（浮窗显示列）、taskbar（任务栏行情条）。
 * 版本 1：opacity 上限/下限从 0.5–1 放宽到 0.2–1（用户点名要透明度调整）。
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const CONFIG_VERSION = 8;

/** 全局配色：浅色系为底，差别只在强调色。顺序即管理窗口下拉顺序。 */
const THEMES = Object.freeze(['blue', 'green', 'orange', 'purple']);
const DEFAULT_THEME = 'blue';
/** 旧版 panelBg 默认 75% 黑，浅色主题下要迁移掉（仅迁移这个精确值）。 */
const LEGACY_DARK_PANEL_BG = Object.freeze({ r: 0, g: 0, b: 0, a: 191 });

/**
 * 浮窗可用的显示列，顺序即默认顺序（对齐 StockWidget METRIC_SPECS）。
 * profit（浮盈）需要成本价、kline（迷你图）本轮未做，故不在列表里。
 */
const COLUMN_KEYS = Object.freeze([
  'name',
  'price',
  'change',
  'changePct',
  'b1s1',
  'commi',
  'volume',
  'amount',
  'average',
  'volumeRatio',
]);
const DEFAULT_COLUMNS = Object.freeze(['name', 'price', 'changePct']);

/** 可点击排序的指标 id（对应 StockWidget SORTABLE_HEADERS）。 */
const SORTABLE_COLUMNS = Object.freeze([
  'price',
  'change',
  'changePct',
  'commi',
  'volume',
  'amount',
  'average',
  'volumeRatio',
]);

/** 浮窗翻页模式：first=只显示第一屏，manual=手动，auto=自动轮播。 */
const FLOAT_PAGING_MODES = Object.freeze(['first', 'manual', 'auto']);

const TASKBAR_EDGES = Object.freeze(['auto', 'top', 'bottom', 'left', 'right']);

/** 浮窗字号（px），对应 StockWidget 的 font_size（pt） */
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 13;

const DEFAULTS = Object.freeze({
  version: CONFIG_VERSION,
  /** 自选代码键列表，例如 ["sh600000", "hk00700"] */
  codes: [],
  /**
   * 浮窗逐只显示/隐藏（对齐 StockWidget watchlist 的 checked）。
   * null（缺省）= 全部可见：旧配置升级后必须保持原有行为，不能一升级就空窗。
   * 数组 = 白名单，只显示这些代码；顺序无关，浮窗始终按 codes 的相对顺序渲染。
   * [] 是合法值（用户「全不选」），语义与 null 不同，不要折叠成 null。
   */
  visibleCodes: null,
  /** 浮窗位置与尺寸 { x, y, width, height } */
  bounds: null,
  /** 刷新间隔（毫秒），默认 2s */
  refreshMs: 2000,
  /** 鼠标穿透（点击穿透）状态 */
  clickThrough: false,
  /** 开机自启 */
  startOnBoot: false,
  /** 启动时是否隐藏浮窗 */
  hidden: false,
  /** 浮窗不透明度 0.2 - 1（整窗 setOpacity），StockWidget 默认 90% */
  opacity: 0.9,
  /** 浮窗显示的列 id 列表（有序） */
  columns: DEFAULT_COLUMNS.slice(),
  /**
   * 浮窗最多显示的行数。StockWidget float_max_rows 默认 3；
   * <=0 表示不分页、全显示并保留滚动（老配置的既有能力）。
   */
  floatMaxRows: 3,
  /** 翻页模式：first | manual | auto，StockWidget 默认 manual */
  floatPaging: 'manual',
  /** 自动翻页间隔（秒），StockWidget 默认 5 */
  floatPageInterval: 5,
  /** 当前排序指标 id；null = 按自选顺序 */
  sortKey: null,
  /** 排序方向：true = 降序（StockWidget descending 默认 True） */
  sortDescending: true,
  /**
   * 面板底色 rgba 四分量（任务栏行情条）。浅色主题默认透明白，
   * StockWidget 的 75% 黑是旧版默认值，版本 7 起自动迁移。
   */
  panelBg: { r: 255, g: 255, b: 255, a: 230 },
  /** 全局配色预设：blue | green | orange | purple */
  theme: DEFAULT_THEME,
  /** 统一颜色：true = 所有指标用文字色；false = 按涨跌着色（选股王既有预期） */
  unicolor: false,
  /** 显示网格线（StockWidget grid_visible 默认 False） */
  grid: false,
  /** 显示市场标签（纯文字灰小字，不做底色 chip） */
  marketTag: false,
  /** 浮窗字号 px，10 - 13，默认 11（版本 4 从 12 降下来） */
  fontSize: 11,
  /** 任务栏行情条 */
  taskbar: {
    /** 开关 */
    enabled: false,
    /** 贴哪条边：auto | top | bottom | left | right */
    edge: 'auto',
    /** 内容来源：index（主要指数）| watch（我的自选） */
    source: 'index',
    /** 条目数 */
    count: 5,
    /** 超出宽度时自动横向滚动 */
    scroll: true,
    /** 沿边长度（px），0 = 铺满可用区 */
    width: 0,
    /** 目标显示器 id，null = 主显示器 */
    displayId: null,
  },
  /**
   * AI 汇总（OpenAI 兼容接口）。非敏感配置放这里，会随 config 广播给所有窗口；
   * API Key 绝不在这里，见 userData/secrets.json 的 AI_API_KEY。
   */
  ai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    temperature: 0.2,
    timeoutMs: 300000,
    auto: false,
  },
});

function configPath() {
  if (process.env.NR_CONFIG_PATH) return process.env.NR_CONFIG_PATH;
  return path.join(app.getPath('userData'), 'config.json');
}

function sanitizeCodes(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const key = typeof item === 'string' ? item.trim() : '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * visibleCodes：null（缺省）= 全部可见，数组 = 白名单。
 * 数组里不在 codes 中的项一律剔除并去重；保留用户在 codes 里的相对顺序
 * （由渲染侧按 codes 过滤实现，这里不排序）。[] 保持为 []，不要变成 null。
 */
function sanitizeVisibleCodes(value, codes) {
  if (!Array.isArray(value)) return null;
  const valid = new Set(Array.isArray(codes) ? codes : []);
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const key = typeof item === 'string' ? item.trim() : '';
    if (!key || !valid.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function sanitizeBounds(value) {
  if (!value || typeof value !== 'object') return null;
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  const x = num(value.x);
  const y = num(value.y);
  const width = num(value.width);
  const height = num(value.height);
  if (x === null || y === null || width === null || height === null) return null;
  // 浮窗最小宽 240（版本 4 起）；高度下限放宽到 40，避免 1–2 只票的小窗被判定为坏值。
  if (width < 240 || height < 40) return null;
  return { x, y, width, height };
}

function sanitizePanelBg(value) {
  const src = value && typeof value === 'object' ? value : {};
  const base = DEFAULTS.panelBg;
  const channel = (v, fallback) =>
    Number.isFinite(v) ? Math.min(255, Math.max(0, Math.round(v))) : fallback;
  return {
    r: channel(src.r, base.r),
    g: channel(src.g, base.g),
    b: channel(src.b, base.b),
    // StockWidget 的 MIN_BG_ALPHA_PCT = 1（view_options.py:9），不允许全透明面板
    a: Number.isFinite(src.a) ? Math.min(255, Math.max(1, Math.round(src.a))) : base.a,
  };
}

function sanitizeFontSize(value) {
  return Number.isFinite(value)
    ? Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(value)))
    : DEFAULTS.fontSize;
}

function sanitizeColumns(value) {
  if (!Array.isArray(value)) return DEFAULT_COLUMNS.slice();
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const key = typeof item === 'string' ? item.trim() : '';
    if (!COLUMN_KEYS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  if (!out.includes('name')) out.unshift('name');
  if (out.length < 2 || !out.includes('price')) out.push('price');
  return out.slice(0, COLUMN_KEYS.length);
}

function sanitizeFloatMaxRows(value) {
  // 0 = 不分页（全显示 + 滚动），上限防止有人填 9999 把窗口撑爆
  return Number.isFinite(value)
    ? Math.min(20, Math.max(0, Math.round(value)))
    : DEFAULTS.floatMaxRows;
}

function sanitizeFloatPaging(value) {
  return FLOAT_PAGING_MODES.includes(value) ? value : DEFAULTS.floatPaging;
}

function sanitizeTheme(value) {
  return THEMES.includes(value) ? value : DEFAULT_THEME;
}

function isLegacyDarkPanelBg(bg) {
  return (
    bg &&
    Number(bg.r) === LEGACY_DARK_PANEL_BG.r &&
    Number(bg.g) === LEGACY_DARK_PANEL_BG.g &&
    Number(bg.b) === LEGACY_DARK_PANEL_BG.b &&
    Number(bg.a) === LEGACY_DARK_PANEL_BG.a
  );
}

function sanitizeFloatPageInterval(value) {
  return Number.isFinite(value)
    ? Math.min(60, Math.max(1, Math.round(value)))
    : DEFAULTS.floatPageInterval;
}

function sanitizeSortKey(value) {
  return SORTABLE_COLUMNS.includes(value) ? value : null;
}

function sanitizeTaskbar(value) {
  const src = value && typeof value === 'object' ? value : {};
  const base = DEFAULTS.taskbar;
  return {
    enabled: Boolean(src.enabled),
    edge: TASKBAR_EDGES.includes(src.edge) ? src.edge : base.edge,
    source: src.source === 'watch' ? 'watch' : base.source,
    count: Number.isFinite(src.count)
      ? Math.min(20, Math.max(1, Math.round(src.count)))
      : base.count,
    scroll: src.scroll !== false,
    width: Number.isFinite(src.width) ? Math.max(0, Math.round(src.width)) : 0,
    displayId: Number.isFinite(src.displayId) ? src.displayId : null,
  };
}

function sanitizeAi(value) {
  const src = value && typeof value === 'object' ? value : {};
  const base = DEFAULTS.ai;
  const baseUrl = typeof src.baseUrl === 'string' ? src.baseUrl.trim().replace(/\/+$/, '') : '';
  return {
    // 只收 http(s)，避免误填 file:// 之类的本地协议
    baseUrl: /^https?:\/\//i.test(baseUrl) ? baseUrl.slice(0, 300) : base.baseUrl,
    model: typeof src.model === 'string' && src.model.trim() ? src.model.trim().slice(0, 120) : base.model,
    temperature: Number.isFinite(src.temperature)
      ? Math.min(1, Math.max(0, src.temperature))
      : base.temperature,
    timeoutMs: Number.isFinite(src.timeoutMs)
      ? Math.min(600000, Math.max(5000, Math.round(src.timeoutMs)))
      : base.timeoutMs,
    auto: Boolean(src.auto),
  };
}

function normalize(raw) {
  const cfg = Object.assign({}, DEFAULTS, raw && typeof raw === 'object' ? raw : {});
  cfg.version = CONFIG_VERSION;
  cfg.codes = sanitizeCodes(cfg.codes);
  // 必须在 codes 之后：visibleCodes 会剔除已不在自选里的代码
  cfg.visibleCodes = sanitizeVisibleCodes(cfg.visibleCodes, cfg.codes);
  cfg.bounds = sanitizeBounds(cfg.bounds);
  cfg.refreshMs = Number.isFinite(cfg.refreshMs)
    ? Math.min(60000, Math.max(500, Math.round(cfg.refreshMs)))
    : DEFAULTS.refreshMs;
  cfg.clickThrough = Boolean(cfg.clickThrough);
  cfg.startOnBoot = Boolean(cfg.startOnBoot);
  cfg.hidden = Boolean(cfg.hidden);
  cfg.opacity = Number.isFinite(cfg.opacity)
    ? Math.min(1, Math.max(0.2, cfg.opacity))
    : DEFAULTS.opacity;
  cfg.columns = sanitizeColumns(cfg.columns);
  cfg.floatMaxRows = sanitizeFloatMaxRows(cfg.floatMaxRows);
  cfg.floatPaging = sanitizeFloatPaging(cfg.floatPaging);
  cfg.floatPageInterval = sanitizeFloatPageInterval(cfg.floatPageInterval);
  cfg.sortKey = sanitizeSortKey(cfg.sortKey);
  cfg.sortDescending = cfg.sortDescending !== false;
  cfg.panelBg = sanitizePanelBg(cfg.panelBg);
  cfg.theme = sanitizeTheme(cfg.theme);
  // 版本 7：旧版默认的 75% 黑面板底色在浅色主题下会变成一条黑任务栏，
  // 只在「仍是旧默认值」时迁移；用户自己调过的颜色一律保留。
  if (Number(raw && raw.version) < 7 && isLegacyDarkPanelBg(raw && raw.panelBg)) {
    cfg.panelBg = Object.assign({}, DEFAULTS.panelBg);
  }
  cfg.unicolor = Boolean(cfg.unicolor);
  cfg.grid = Boolean(cfg.grid);
  cfg.marketTag = Boolean(cfg.marketTag);
  // 版本 4：老配置（version < 4）里存的字号一律降回新默认 11。
  // 12 是上一轮的默认值、不是用户主动选的，否则「默认 11」对现有用户不生效。
  if (!raw || typeof raw !== 'object' || Number(raw.version) < 4) {
    cfg.fontSize = DEFAULTS.fontSize;
  }
  cfg.fontSize = sanitizeFontSize(cfg.fontSize);
  cfg.taskbar = sanitizeTaskbar(cfg.taskbar);
  cfg.ai = sanitizeAi(cfg.ai);
  return cfg;
}

function load() {
  const file = configPath();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return normalize(JSON.parse(raw));
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // 配置文件损坏时不要直接抛掉：退化为默认配置，另存一份损坏文件以便排查。
      try {
        fs.renameSync(file, `${file}.broken-${Date.now()}`);
      } catch (_) {
        /* ignore */
      }
    }
    return normalize(null);
  }
}

function save(cfg) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = JSON.stringify(normalize(cfg), null, 2);
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
  return cfg;
}

function patch(cfg, changes) {
  const next = normalize(Object.assign({}, cfg, changes));
  return save(next);
}

module.exports = {
  CONFIG_VERSION,
  DEFAULTS,
  COLUMN_KEYS,
  DEFAULT_COLUMNS,
  SORTABLE_COLUMNS,
  FLOAT_PAGING_MODES,
  THEMES,
  TASKBAR_EDGES,
  configPath,
  load,
  save,
  patch,
  normalize,
};
