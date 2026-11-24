'use strict';

/* 浮窗渲染进程：只负责展示，不发起任何网络请求（数据由主进程直连行情源后推送）。 */

const widgetEl = document.getElementById('widget');
const rowsEl = document.getElementById('rows');
const emptyEl = document.getElementById('empty');
const emptyLineEl = document.getElementById('empty-line');
const metaEl = document.getElementById('meta');
const gridEl = document.getElementById('grid');
const colsEl = document.getElementById('cols');
const headRowEl = document.getElementById('head-row');
const barEl = document.getElementById('bar');
const btnAdd = document.getElementById('btn-add');
const btnHide = document.getElementById('btn-hide');
const btnClickThrough = document.getElementById('btn-clickthrough');
const pagerEl = document.getElementById('pager');
const pagePrevBtn = document.getElementById('page-prev');
const pageNextBtn = document.getElementById('page-next');
const pageLabelEl = document.getElementById('page-label');

/*
 * 指标定义（对齐 StockWidget METRIC_SPECS 的子集）。
 * profit（浮盈）需要成本价、kline（迷你图）本轮未做，故不列。
 * sortable=true 的列对应 SORTABLE_HEADERS，可点击表头排序。
 */
const METRIC_DEFS = [
  { id: 'name', label: '名称', align: 'left', sortable: false },
  { id: 'price', label: '现价', align: 'right', sortable: true },
  { id: 'change', label: '涨跌', align: 'right', sortable: true },
  { id: 'changePct', label: '涨幅', align: 'right', sortable: true },
  { id: 'b1s1', label: '买一/卖一', align: 'right', sortable: false },
  { id: 'commi', label: '委比', align: 'right', sortable: true },
  { id: 'volume', label: '成交量', align: 'right', sortable: true },
  { id: 'amount', label: '成交额', align: 'right', sortable: true },
  { id: 'average', label: '均值', align: 'right', sortable: true },
  { id: 'volumeRatio', label: '量比', align: 'right', sortable: true },
];

/*
 * 规范 3.2：默认三列 名称 46% / 现价 26% / 涨幅 28%。
 * 列数 > 3 时名称固定 40%，其余均分剩余 60%。
 */
const COLUMN_WEIGHTS = {
  name: 46,
  price: 26,
  change: 24,
  changePct: 28,
  b1s1: 30,
  commi: 24,
  volume: 28,
  amount: 28,
  average: 24,
  volumeRatio: 22,
};

/** 空态占位高度，与 styles.css 里 .empty 的 min-height 保持一致（3 行） */
const EMPTY_H = 45;
const FALLBACK_ROW_H = 15;
/** #widget 的上下内边距（2px + 2px） */
const PAD_V = 4;

const state = {
  config: null,
  payload: { quotes: [], error: null, at: null, missing: [] },
  meta: new Map(),
  /** 当前页码（0 起），仅存在于内存；排序/翻页不改自选原始顺序 */
  pageIndex: 0,
  pagingTimer: null,
  /** 最近一次分页信息，供截图脚本读取 */
  page: { index: 0, count: 1, start: 0, stop: 0, limit: 0, controls: false },
};

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function marketTag(market) {
  const map = { sh: 'SH', sz: 'SZ', bj: 'BJ', hk: 'HK', us: 'US', gb: 'GL' };
  return map[market] || (market || '').toUpperCase();
}

function tone(value) {
  if (value == null) return 'flat';
  if (value > 0) return 'up';
  if (value < 0) return 'down';
  return 'flat';
}

function asNumber(value) {
  // null / undefined / '' 都是缺失，不能变成 0（否则会污染排序与显示）
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/*
 * StockWidget format_value（quote_presentation.py:30-39）：
 * 先除以 lot_size 取整，再按阈值缩写。注意阈值比较用的是带符号值，
 * 负数永远走第一条（成交量/额不会为负，这里保持与源码一致的写法）。
 */
function formatValue(value, lotSize) {
  const raw = asNumber(value);
  if (raw == null) return '-';
  const lot = Number(lotSize) > 0 ? Number(lotSize) : 1;
  const v = Math.trunc(raw / lot);
  if (v < 1e4) return String(v);
  if (v < 1e8) return (v / 1e4).toFixed(2) + '万';
  if (v < 1e12) return (v / 1e8).toFixed(2) + '亿';
  return (v / 1e12).toFixed(2) + '万亿';
}

function formatSigned(value, digits) {
  const n = asNumber(value);
  if (n == null) return '-';
  return (n > 0 ? '+' : '') + n.toFixed(digits == null ? 2 : digits);
}

function formatPercent(value) {
  const n = asNumber(value);
  if (n == null) return '-';
  return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
}

/**
 * 行情时间：dataAt 是上游返回的行情时间，at 只是拉取时刻。
 * 同一天只显示 HH:MM:SS；跨天带日期前缀，避免把上一交易日的收盘价看成刚更新。
 * 跨年补上年份，同年的旧日期用 MM-DD 省浮窗宽度。
 */
function quoteTimeOf(payload) {
  const raw = payload && (payload.dataAt || payload.at);
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (v) => String(v).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) return time;
  const date =
    d.getFullYear() === today.getFullYear()
      ? `${p(d.getMonth() + 1)}-${p(d.getDate())}`
      : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${date} ${time}`;
}

function activeColumns() {
  const list =
    state.config && Array.isArray(state.config.columns) && state.config.columns.length
      ? state.config.columns
      : ['name', 'price', 'changePct'];
  const known = METRIC_DEFS.filter((def) => list.includes(def.id));
  if (!known.length) return [METRIC_DEFS[0], METRIC_DEFS[1], METRIC_DEFS[3]];
  return known;
}

function columnWidths(columns) {
  const hasName = columns.some((def) => def.id === 'name');
  if (!hasName) {
    const each = 100 / columns.length;
    return columns.map((def) => ({ def, pct: each }));
  }
  if (columns.length > 3) {
    const rest = 60 / (columns.length - 1);
    return columns.map((def) => ({ def, pct: def.id === 'name' ? 40 : rest }));
  }
  const total = columns.reduce((sum, def) => sum + (COLUMN_WEIGHTS[def.id] || 26), 0);
  return columns.map((def) => ({ def, pct: ((COLUMN_WEIGHTS[def.id] || 26) / total) * 100 }));
}

// ------------------------------------------------------------ StockWidget 呈现
function isIndexType(type) {
  return String(type || '').trim() === '指';
}

function cnMarket(market) {
  return ['sh', 'sz', 'bj'].includes(String(market || '').toLowerCase());
}

/** 现价精度：3 位仅「基」或美股，其余 2 位（quote_presentation.py:254-256）。 */
function priceDigits(type, market) {
  return type === '基' || String(market || '').toLowerCase() === 'us' ? 3 : 2;
}

/** 五档数量格式化：abs>10000 → x.xx万，否则整数；signed 时补 +/-。 */
function formatBookVolume(value, lotSize, signed) {
  const raw = asNumber(value);
  if (raw == null) return '-';
  const lot = Number(lotSize) > 0 ? Number(lotSize) : 1;
  const v = Math.trunc(raw / lot);
  const sign = signed && v >= 0 ? '+' : '';
  if (Math.abs(v) > 10000) return sign + (v / 1e4).toFixed(2) + '万';
  return sign + String(v);
}

function sumLevels(values) {
  let sum = 0;
  for (const item of values || []) {
    const n = asNumber(item);
    if (n != null) sum += n;
  }
  return sum;
}

/*
 * 把一条原始行情整理成 StockWidget 的呈现结果：
 * 每个指标给 { text, tone }，并额外给出排序用的数值（缺失一律 null）。
 */
function presentQuote(quote, meta) {
  const market = String(quote.market || (meta && meta.market) || '').toLowerCase();
  const type = String(quote.type || (meta && meta.type) || '');
  const index = isIndexType(type);
  const digits = priceDigits(type, market);
  const cn = cnMarket(market);

  // 盘前填充（quote_presentation.py:259-270）
  const prevClose = asNumber(quote.prevClose);
  let price = asNumber(quote.price);
  if ((price == null || price === 0) && prevClose) price = prevClose;
  let open = asNumber(quote.open);
  let high = asNumber(quote.high);
  let low = asNumber(quote.low);
  if (open == null || open === 0) {
    open = price;
    high = price;
    low = price;
  }

  const book = quote.fiveLevels || {};
  const buy1 = asNumber(book.buyPrice && book.buyPrice[0]);
  const sell1 = asNumber(book.sellPrice && book.sellPrice[0]);
  const buyVol1 = asNumber(book.buyVol && book.buyVol[0]);
  const sellVol1 = asNumber(book.sellVol && book.sellVol[0]);
  // 集合竞价：买一 == 卖一且有量 → 现价取撮合价（quote_presentation.py:285-287）。
  // 额外的「有量」判定用于港/美上游五档残量为 0 的情况（否则会显示 0 0）。
  const auction =
    !index &&
    buy1 != null &&
    sell1 != null &&
    buy1 > 0 &&
    buy1 === sell1 &&
    (sellVol1 > 0 || asNumber(book.buyVol && book.buyVol[1]) > 0);
  if (auction) price = sell1;

  // change / pct 用现价自算（规范算法），原始字段仅在缺 prevClose 时兜底
  let change = prevClose ? price - prevClose : null;
  if (change == null) change = asNumber(quote.change);
  let changePct = prevClose ? (price / prevClose - 1) * 100 : null;
  if (changePct == null) changePct = asNumber(quote.changePct);

  // 箭头：high>low 且现价 == 最高 → ↑，== 最低 → ↓
  let arrow = '';
  if (high != null && low != null && high > low && price != null) {
    if (price === high) arrow = '↑';
    else if (price === low) arrow = '↓';
  }

  // 成交量：腾讯 A 股已是「手」、港美已是「股」，与 StockWidget lot_size=1 同口径
  const rawVolume = asNumber(quote.volume);
  let volumeText = '-';
  let volumeSort = null;
  if (rawVolume != null && rawVolume !== 0) {
    volumeText = formatValue(rawVolume, 1);
    // 排序统一到「股」：A 股上游是手，港美是股（StockWidget deals_vol 为股）。
    volumeSort = rawVolume * (cn ? 100 : 1);
  }

  // 成交额：A 股 f[37] 是万元，乘回元再走 1e4/1e8/1e12 阈值
  const rawAmount = asNumber(quote.amount);
  let amountYuan = null;
  if (rawAmount != null && rawAmount !== 0) {
    amountYuan = rawAmount * (quote.amountUnit === '万' ? 1e4 : 1);
  }
  const amountText = amountYuan == null ? '-' : formatValue(amountYuan, 1);

  // 均值：优先用 成交额/成交量 自算（港美 f[51] 不是均价），失败再用上游均价
  let shares = rawVolume != null ? rawVolume * (cn ? 100 : 1) : null;
  let average = null;
  if (amountYuan != null && shares != null && shares > 0) average = amountYuan / shares;
  if (average == null) average = asNumber(quote.avgPrice);
  if (index) average = null;
  const averageText = average == null ? '-' : Number(average).toFixed(digits);

  // 委比 = 100*(Σ买五 - Σ卖五)/(Σ买五 + Σ卖五)，分母 0 → '-'；指数一律 '-'。
  // 只有 A 股上游给完整五档；港/美只给一档残量，禁止拼凑成委比。
  const buySum = sumLevels(book.buyVol);
  const sellSum = sumLevels(book.sellVol);
  let commi = null;
  if (!index && cn && buySum + sellSum > 0) commi = (100 * (buySum - sellSum)) / (buySum + sellSum);
  const commiText = commi == null ? '-' : (commi > 0 ? '+' : '') + commi.toFixed(2) + '%';

  // 买一/卖一（BidAskCell）：指数 '-'；集合竞价与连续竞价分开处理
  let b1s1 = { text: '-', tone: 'flat' };
  if (!index) {
    if (auction) {
      // 集合竞价：配对量取卖一量，未配对量取买二或 -卖二，带符号（:293-296）
      const paired = sellVol1 != null ? sellVol1 : 0;
      const unpaired =
        asNumber(book.buyVol && book.buyVol[1]) != null
          ? asNumber(book.buyVol[1])
          : -(asNumber(book.sellVol && book.sellVol[1]) || 0);
      b1s1 = {
        text: `${formatBookVolume(paired, 1)} ${formatBookVolume(unpaired, 1, true)}`,
        tone: 'flat',
      };
    } else {
      const marker =
        price != null && buy1 != null && price === buy1 && buyVol1 > 0
          ? '◀'
          : price != null && sell1 != null && price === sell1 && sellVol1 > 0
            ? '▶'
            : '';
      const b1 = buy1 != null && buy1 > 0 && buyVol1 > 0 ? formatBookVolume(buyVol1, 1) : '-';
      const s1 = sell1 != null && sell1 > 0 && sellVol1 > 0 ? formatBookVolume(sellVol1, 1) : '-';
      // 两边都没量 = 上游没给盘口，显示 '-' 而不是 "- -"
      b1s1 =
        b1 === '-' && s1 === '-'
          ? { text: '-', tone: 'flat' }
          : { text: [b1, marker, s1].filter(Boolean).join(' '), tone: 'flat' };
    }
  }

  // 量比：非有限、<0 视为无效；港/美上游该位不是量比，同样 '-'
  const vrRaw = asNumber(quote.volumeRatio);
  const vrValid = cn && vrRaw != null && vrRaw >= 0;
  const vrText = vrValid ? vrRaw.toFixed(2) : '-';

  return {
    key: quote.key,
    market,
    type,
    index,
    digits,
    price,
    prevClose,
    open,
    high,
    low,
    change,
    changePct,
    arrow,
    volumeText,
    amountText,
    average,
    averageText,
    commi,
    commiText,
    b1s1,
    vr: vrValid ? vrRaw : null,
    vrText,
    sortValues: {
      price,
      change,
      changePct,
      commi,
      volume: volumeSort,
      amount: amountYuan,
      average,
      volumeRatio: vrValid ? vrRaw : null,
    },
  };
}

function metricCell(id, p) {
  switch (id) {
    case 'price':
      return { text: `${p.price == null ? '-' : p.price.toFixed(p.digits)}${p.arrow}`, tone: tone(p.change) };
    case 'change':
      return { text: formatSigned(p.change), tone: tone(p.change) };
    case 'changePct':
      return { text: formatPercent(p.changePct), tone: tone(p.changePct) };
    case 'b1s1':
      return p.b1s1;
    case 'commi':
      return { text: p.commiText, tone: tone(p.commi) };
    case 'volume':
      return { text: p.volumeText, tone: 'flat' };
    case 'amount':
      return { text: p.amountText, tone: 'flat' };
    case 'average':
      return { text: p.averageText, tone: tone(p.average != null ? p.average - p.prevClose : null) };
    case 'volumeRatio':
      return { text: p.vrText, tone: tone(p.vr != null ? p.vr - 1 : null) };
    default:
      return { text: '-', tone: 'flat' };
  }
}

function ensureMeta() {
  const codes = (state.config && state.config.codes) || [];
  if (!codes.length) return Promise.resolve();
  return window.nrDesktop
    .lookupCodes(codes)
    .then((list) => {
      state.meta = new Map((list || []).map((item) => [item.key, item]));
    })
    .catch(() => {});
}

// ---------------------------------------------------------------- 令牌
/* 面板底色 / 字号 / 网格线：主进程只存配置，实际生效值由这里写进 CSS 变量 */
function applyTokens() {
  const cfg = state.config || {};
  const size = Number(cfg.fontSize) || 11;
  widgetEl.style.setProperty('--font-size', `${size}px`);
  /* 11px × 1.42 = 15.62，向下取 15：5 只票实测整窗 107–108px，
     才能满足「≤110px」的验收（四舍五入会到 16px，整窗 116px 超限）。 */
  widgetEl.style.setProperty('--row-h', `${Math.floor(size * 1.42)}px`);

  const bg = cfg.panelBg || { r: 0, g: 0, b: 0, a: 191 };
  const alpha = Math.round((Number(bg.a) || 0) / 255 * 1000) / 1000;
  widgetEl.style.setProperty('--panel-bg', `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${alpha})`);

  widgetEl.classList.toggle('show-grid', Boolean(cfg.grid));
}

// ---------------------------------------------------------------- 表头 / 列
function toggleSort(metricId) {
  const cfg = state.config || {};
  let descending = true;
  if (cfg.sortKey === metricId) descending = cfg.sortDescending === false;
  window.nrDesktop
    .setConfig({ sortKey: metricId, sortDescending: descending })
    .then((config) => {
      state.config = config || state.config;
      render();
    })
    .catch(() => {});
}

function renderHead() {
  const columns = activeColumns();
  const widths = columnWidths(columns);
  const cfg = state.config || {};
  colsEl.textContent = '';
  headRowEl.textContent = '';
  for (const { def, pct } of widths) {
    const col = document.createElement('col');
    col.style.width = `${pct}%`;
    colsEl.appendChild(col);

    const th = document.createElement('th');
    th.className = def.align === 'left' ? 'name' : 'num';
    if (def.sortable) {
      const desc = cfg.sortKey === def.id ? cfg.sortDescending !== false : true;
      th.classList.add('sortable');
      th.dataset.metric = def.id;
      th.title = '点击排序（再次点击切换升降序）';
      th.textContent = def.label + (cfg.sortKey === def.id ? (desc ? ' ▼' : ' ▲') : '');
      th.addEventListener('click', () => toggleSort(def.id));
    } else {
      th.textContent = def.label;
    }
    headRowEl.appendChild(th);
  }
}

// ---------------------------------------------------------------- 行
function makeNameCell(record) {
  const nameTd = document.createElement('td');
  nameTd.className = 'name';
  const wrap = document.createElement('div');
  wrap.className = 'display';

  // 市场标签默认不渲染（规范 3.1）；开启后也只是纯文字灰小字，不做底色 chip
  if (state.config && state.config.marketTag) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = marketTag(record.market);
    wrap.appendChild(tag);
  }

  const nm = document.createElement('span');
  nm.className = 'nm';
  nm.textContent = record.name || record.key;

  const cd = document.createElement('span');
  cd.className = 'cd';
  cd.textContent = record.code || '';

  wrap.appendChild(nm);
  wrap.appendChild(cd);
  nameTd.appendChild(wrap);
  return nameTd;
}

function renderRow(quote, meta, presentation) {
  const columns = activeColumns();
  const unicolor = Boolean(state.config && state.config.unicolor);
  const record = {
    key: quote.key,
    market: quote.market || (meta && meta.market),
    name: quote.name || (meta && meta.name) || quote.key,
    code: quote.code || (meta && meta.code) || '',
  };
  const tr = document.createElement('tr');
  tr.dataset.key = quote.key;

  for (const def of columns) {
    if (def.id === 'name') {
      tr.appendChild(makeNameCell(record));
      continue;
    }
    const info = metricCell(def.id, presentation);
    const td = document.createElement('td');
    td.className = unicolor ? 'uno' : info.tone || 'flat';
    td.textContent = info.text;
    tr.appendChild(td);
  }
  return tr;
}

function renderMissingRow(meta) {
  const columns = activeColumns();
  const tr = document.createElement('tr');
  tr.className = 'missing';
  tr.dataset.key = meta.key;
  for (const def of columns) {
    if (def.id === 'name') {
      const nameTd = makeNameCell(meta);
      const miss = document.createElement('span');
      miss.className = 'miss';
      miss.textContent = '未取到';
      nameTd.querySelector('.display').appendChild(miss);
      tr.appendChild(nameTd);
      continue;
    }
    const td = document.createElement('td');
    td.textContent = '-';
    tr.appendChild(td);
  }
  return tr;
}

// ---------------------------------------------------------------- 排序 / 翻页
/*
 * StockWidget sorted_quote_indices（quote_presentation.py:424-435）：
 * 有效值参与排序，缺失值永远沉底；只重排行，不修改自选原始顺序。
 */
function sortRows(rows) {
  const key = state.config && state.config.sortKey;
  if (!key) return rows;
  const desc = state.config.sortDescending !== false;
  const valid = [];
  const missing = [];
  for (const row of rows) {
    if (row.kind !== 'quote' || !row.presentation) {
      missing.push(row);
      continue;
    }
    const value = asNumber(row.presentation.sortValues[key]);
    if (value == null) {
      missing.push(row);
    } else {
      valid.push({ row, value });
    }
  }
  valid.sort((a, b) => (desc ? b.value - a.value : a.value - b.value));
  return [...valid.map((entry) => entry.row), ...missing];
}

/*
 * StockWidget page_slice（view_options.py:170-177）：
 * limit <= 0 → 全显示不分页；否则 count=ceil(total/limit)，页码夹在 [0,count-1]，
 * mode=='first' 永远停在第一页，controls 仅在 mode!='first' 且 count>1 时出现。
 */
function pageSlice(total) {
  const cfg = state.config || {};
  const limit = asNumber(cfg.floatMaxRows);
  const mode = cfg.floatPaging || 'manual';
  const safeTotal = Math.max(0, total);
  if (limit == null || limit <= 0) {
    return { index: 0, count: 1, start: 0, stop: safeTotal, limit: 0, controls: false, mode };
  }
  const count = Math.max(1, Math.ceil(safeTotal / limit));
  let index = state.pageIndex;
  if (mode === 'first') index = 0;
  else index = Math.min(Math.max(index, 0), count - 1);
  state.pageIndex = index;
  return {
    index,
    count,
    start: index * limit,
    stop: Math.min(safeTotal, index * limit + limit),
    limit,
    controls: mode !== 'first' && count > 1,
    mode,
  };
}

function renderPager(slice) {
  if (!pagerEl) return;
  pagerEl.classList.toggle('show', slice.controls);
  if (!slice.controls) {
    setText(pageLabelEl, '');
    return;
  }
  setText(pageLabelEl, `${slice.index + 1}/${slice.count}`);
  if (pagePrevBtn) pagePrevBtn.disabled = slice.index <= 0;
  if (pageNextBtn) pageNextBtn.disabled = slice.index >= slice.count - 1;
}

function stepPage(delta) {
  const cfg = state.config || {};
  const limit = asNumber(cfg.floatMaxRows);
  if (limit == null || limit <= 0) return;
  const total = orderedRows().length;
  const count = Math.max(1, Math.ceil(Math.max(0, total) / limit));
  if (count <= 1) return;
  state.pageIndex = Math.min(Math.max(state.pageIndex + delta, 0), count - 1);
  render();
}

function startPaging() {
  if (state.pagingTimer) {
    clearInterval(state.pagingTimer);
    state.pagingTimer = null;
  }
  const cfg = state.config || {};
  if (cfg.floatPaging !== 'auto') return;
  const interval = Math.max(1, asNumber(cfg.floatPageInterval) || 5) * 1000;
  state.pagingTimer = setInterval(() => {
    const limit = asNumber(cfg.floatMaxRows);
    if (limit == null || limit <= 0) return;
    const total = orderedRows().length;
    const count = Math.max(1, Math.ceil(Math.max(0, total) / limit));
    if (count <= 1) return;
    state.pageIndex = (state.pageIndex + 1) % count;
    render();
  }, interval);
}

// ---------------------------------------------------------------- 渲染
/*
 * 逐只可见性（对齐 StockWidget checked_codes）：
 * visibleCodes == null → 全部可见（旧配置兼容）；数组 → 白名单。
 * 顺序一律跟随 config.codes，绝不按 visibleCodes 的书写顺序重排浮窗。
 */
function orderedCodes() {
  const config = state.config || { codes: [] };
  const codes = Array.isArray(config.codes) ? config.codes : [];
  if (!Array.isArray(config.visibleCodes)) return codes.slice();
  const allowed = new Set(config.visibleCodes);
  return codes.filter((key) => allowed.has(key));
}

function visibleCount() {
  return orderedCodes().length;
}

function renderEmpty(payload) {
  const error = payload && payload.error;
  const config = state.config || { codes: [] };
  const all = Array.isArray(config.codes) ? config.codes : [];
  if (error) setText(emptyLineEl, String(error).slice(0, 80));
  else if (!all.length) setText(emptyLineEl, '暂无自选');
  else if (!visibleCount())
    setText(emptyLineEl, '浮窗没在显示任何自选 —— 点右上角 ＋ 打开管理，勾选要显示的');
  else setText(emptyLineEl, '暂无可显示的行情');
}

function orderedRows() {
  const config = state.config || { codes: [] };
  const payload = state.payload || { quotes: [] };
  const codes = orderedCodes();
  const order = new Map(codes.map((key, index) => [key, index]));
  const quotes = [...(payload.quotes || [])].sort(
    (a, b) =>
      (order.get(a.key) == null ? 999 : order.get(a.key)) -
      (order.get(b.key) == null ? 999 : order.get(b.key)),
  );
  // 只渲染可见代码：隐藏票既不出现在行情行里，也不作为缺失行补回。
  const rows = quotes
    .filter((quote) => order.has(quote.key))
    .map((quote) => ({
      kind: 'quote',
      key: quote.key,
      quote,
      meta: state.meta.get(quote.key),
      presentation: null,
    }));
  const seen = new Set(rows.map((row) => row.key));
  // 已添加但行情缺失的代码：明确显示为缺失，不伪造数值
  for (const key of codes) {
    if (seen.has(key)) continue;
    const meta = state.meta.get(key);
    if (meta) rows.push({ kind: 'missing', key, meta });
  }
  return rows;
}

function render() {
  applyTokens();

  const config = state.config || { codes: [] };
  const payload = state.payload || { quotes: [] };
  const allRows = orderedRows();
  for (const row of allRows) {
    if (row.kind === 'quote') row.presentation = presentQuote(row.quote, row.meta);
  }
  const sorted = sortRows(allRows);
  const slice = pageSlice(sorted.length);
  state.page = slice;
  const rows = sorted.slice(slice.start, slice.stop);

  renderHead();
  rowsEl.textContent = '';
  for (const row of rows) {
    rowsEl.appendChild(
      row.kind === 'quote'
        ? renderRow(row.quote, row.meta, row.presentation)
        : renderMissingRow(row.meta),
    );
  }
  renderPager(slice);

  const hasRows = rowsEl.childElementCount > 0;
  emptyEl.style.display = hasRows ? 'none' : 'flex';
  gridEl.style.display = hasRows ? 'table' : 'none';
  if (!hasRows) renderEmpty(payload);

  const sources = new Set((payload.quotes || []).map((q) => q.source));
  const sourceText = sources.size ? [...sources].join('/') : '腾讯/新浪';
  // 「N 只」跟随可见集合：全部可见时就是自选总数，隐藏过一部分时给出 X/总数。
  const shown = visibleCount();
  const watchTotal = (config.codes || []).length;
  setText(
    metaEl,
    `${sourceText} · ${quoteTimeOf(payload)} · ${
      shown === watchTotal ? `${shown} 只` : `显示 ${shown}/${watchTotal} 只`
    }`,
  );

  setText(btnClickThrough, '⤢');
  btnClickThrough.classList.toggle('active', Boolean(config.clickThrough));

  reportHeight();
}

/* 内容驱动高度：顶栏 + 表头 + 行数 × 行高 + 翻页条 + 面板上下内边距 */
function reportHeight() {
  const rows = rowsEl.childElementCount;
  const barH = barEl ? Math.round(barEl.getBoundingClientRect().height) || 15 : 15;
  const headH =
    rows > 0 && headRowEl
      ? Math.round(headRowEl.getBoundingClientRect().height) || 13
      : 13;
  const firstRow = rowsEl.querySelector('tr');
  const rowH = firstRow
    ? Math.round(firstRow.getBoundingClientRect().height) || FALLBACK_ROW_H
    : FALLBACK_ROW_H;
  const bodyH = rows > 0 ? rows * rowH : EMPTY_H;
  const pagerH =
    pagerEl && pagerEl.classList.contains('show')
      ? Math.round(pagerEl.getBoundingClientRect().height) || 15
      : 0;
  const desired = barH + headH + bodyH + pagerH + PAD_V;
  window.nrDesktop.contentHeight(desired);
}

/* 截图/验收脚本用：返回结构化快照（行、每格文本与配色类、分页状态、生效配置）。 */
window.__nrFloatSnapshot = function snapshot() {
  const columns = activeColumns();
  const config = state.config || {};
  return {
    version: 2,
    columns: columns.map((def) => def.id),
    labels: columns.map((def) => def.label),
    page: Object.assign({}, state.page),
    sort: {
      key: (state.config && state.config.sortKey) || null,
      descending: !(state.config && state.config.sortDescending === false),
    },
    rows: Array.from(rowsEl.querySelectorAll('tr')).map((tr) => ({
      key: tr.dataset.key,
      missing: tr.classList.contains('missing'),
      cells: Array.from(tr.children).map((td) => ({ text: td.textContent, cls: td.className })),
    })),
    config: {
      floatMaxRows: state.config && state.config.floatMaxRows,
      floatPaging: state.config && state.config.floatPaging,
      floatPageInterval: state.config && state.config.floatPageInterval,
      visibleCodes: state.config && state.config.visibleCodes,
    },
    /* 逐只可见性证据：total=可见数，watchTotal=自选总数 */
    visible: {
      mode: Array.isArray(config.visibleCodes) ? 'list' : 'all',
      total: visibleCount(),
      watchTotal: (config.codes || []).length,
    },
    size: {
      width: Math.round(widgetEl.getBoundingClientRect().width),
      height: Math.round(widgetEl.getBoundingClientRect().height),
    },
    total: orderedRows().length,
  };
};

/* 验收用：返回当前排序下的完整行序（含缺失沉底）与排序值，不受分页限制。 */
window.__nrFloatOrder = function order() {
  const allRows = orderedRows();
  for (const row of allRows) {
    if (row.kind === 'quote') row.presentation = presentQuote(row.quote, row.meta);
  }
  const key = (state.config && state.config.sortKey) || null;
  return sortRows(allRows).map((row, index) => ({
    index,
    key: row.key,
    kind: row.kind,
    value:
      row.presentation && key != null ? asNumber(row.presentation.sortValues[key]) : null,
  }));
};

function bind() {
  btnAdd.addEventListener('click', () => {
    window.nrDesktop.openManage().catch(() => {});
  });
  btnHide.addEventListener('click', () => {
    window.nrDesktop.hideWidget().catch(() => {});
  });
  btnClickThrough.addEventListener('click', () => {
    const next = !(state.config && state.config.clickThrough);
    window.nrDesktop.setClickThrough(next).catch(() => {});
  });

  if (pagePrevBtn) pagePrevBtn.addEventListener('click', () => stepPage(-1));
  if (pageNextBtn) pageNextBtn.addEventListener('click', () => stepPage(1));

  window.nrDesktop.onQuotes((payload) => {
    state.payload = payload || state.payload;
    render();
  });
  window.nrDesktop.onConfig((config) => {
    const codesChanged =
      !state.config ||
      (config.codes || []).join('|') !== (state.config.codes || []).join('|');
    state.config = config || state.config;
    if (codesChanged) {
      ensureMeta().then(() => {
        startPaging();
        render();
      });
    } else {
      startPaging();
      render();
    }
  });

  window.nrDesktop
    .getConfig()
    .then((config) => {
      state.config = config;
      return ensureMeta();
    })
    .then(() => {
      startPaging();
      render();
    })
    .catch(() => render());

  window.nrDesktop.refresh().catch(() => {});
}

bind();
