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

/** 显示列定义。列宽走百分比（见 columnWidths），这里只描述对齐与文案。 */
const COLUMN_DEFS = [
  { id: 'name', label: '名称', align: 'left' },
  { id: 'price', label: '现价', align: 'right' },
  { id: 'change', label: '涨跌', align: 'right' },
  { id: 'changePct', label: '涨幅', align: 'right' },
  { id: 'volume', label: '成交量', align: 'right' },
  { id: 'amount', label: '成交额', align: 'right' },
];

/*
 * 规范 3.2：默认三列 名称 46% / 现价 26% / 涨幅 28%。
 * 列数 > 3 时名称固定 40%，其余均分剩余 60%。
 */
const COLUMN_WEIGHTS = { name: 46, price: 26, change: 26, changePct: 28, volume: 28, amount: 28 };

/** 空态占位高度，与 styles.css 里 .empty 的 min-height 保持一致（3 行） */
const EMPTY_H = 51;
const FALLBACK_ROW_H = 17;
/** #widget 的上下内边距（4px + 4px） */
const PAD_V = 8;

const state = {
  config: null,
  payload: { quotes: [], error: null, at: null, missing: [] },
  meta: new Map(),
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

function formatSigned(value, digits) {
  if (value == null) return '—';
  const n = Number(value);
  const sign = n > 0 ? '+' : '';
  return sign + n.toFixed(digits == null ? 2 : digits);
}

function formatPrice(value) {
  if (value == null) return '—';
  return Number(value).toFixed(2);
}

function formatPercent(value) {
  if (value == null) return '—';
  const n = Number(value);
  return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
}

function formatVolume(value, unit) {
  if (value == null) return '—';
  const n = Number(value);
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(2) + '亿' + unit;
  if (abs >= 1e4) return (n / 1e4).toFixed(2) + '万' + unit;
  return String(Math.round(n)) + unit;
}

function formatAmount(value, unit) {
  if (value == null) return '—';
  const n = Number(value);
  if (unit === '万') {
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + '亿';
    return String(Math.round(n)) + '万';
  }
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (abs >= 1e4) return (n / 1e4).toFixed(2) + '万';
  return n.toFixed(0);
}

function timeOf(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function activeColumns() {
  const list = (state.config && Array.isArray(state.config.columns) && state.config.columns.length)
    ? state.config.columns
    : ['name', 'price', 'changePct'];
  const known = COLUMN_DEFS.filter((def) => list.includes(def.id));
  if (!known.length) return [COLUMN_DEFS[0], COLUMN_DEFS[1], COLUMN_DEFS[3]];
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
  const size = Number(cfg.fontSize) || 12;
  widgetEl.style.setProperty('--font-size', `${size}px`);
  widgetEl.style.setProperty('--row-h', `${Math.round(size * 1.42)}px`);

  const bg = cfg.panelBg || { r: 0, g: 0, b: 0, a: 191 };
  const alpha = Math.round((Number(bg.a) || 0) / 255 * 1000) / 1000;
  widgetEl.style.setProperty('--panel-bg', `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${alpha})`);

  widgetEl.classList.toggle('show-grid', Boolean(cfg.grid));
}

// ---------------------------------------------------------------- 表头 / 列
function renderHead() {
  const columns = activeColumns();
  const widths = columnWidths(columns);
  colsEl.textContent = '';
  headRowEl.textContent = '';
  for (const { def, pct } of widths) {
    const col = document.createElement('col');
    col.style.width = `${pct}%`;
    colsEl.appendChild(col);

    const th = document.createElement('th');
    th.textContent = def.label;
    th.className = def.align === 'left' ? 'name' : 'num';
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

function cellText(id, quote) {
  switch (id) {
    case 'price':
      return { text: formatPrice(quote.price), tone: tone(quote.change) };
    case 'change':
      return { text: formatSigned(quote.change), tone: tone(quote.change) };
    case 'changePct':
      return { text: formatPercent(quote.changePct), tone: tone(quote.changePct) };
    case 'volume':
      return { text: formatVolume(quote.volume, quote.volumeUnit || ''), tone: 'flat' };
    case 'amount':
      return { text: formatAmount(quote.amount, quote.amountUnit), tone: 'flat' };
    default:
      return { text: '', tone: 'flat' };
  }
}

function renderRow(quote, meta) {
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
    const info = cellText(def.id, quote);
    const td = document.createElement('td');
    td.className = unicolor ? 'uno' : info.tone;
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
    td.textContent = '—';
    tr.appendChild(td);
  }
  return tr;
}

// ---------------------------------------------------------------- 渲染
function renderEmpty(payload) {
  const error = payload && payload.error;
  if (error) setText(emptyLineEl, String(error).slice(0, 80));
  else setText(emptyLineEl, '暂无自选');
}

function render() {
  applyTokens();

  const config = state.config || { codes: [] };
  const payload = state.payload || { quotes: [] };
  const order = new Map(config.codes.map((key, index) => [key, index]));
  const quotes = [...(payload.quotes || [])].sort(
    (a, b) =>
      (order.get(a.key) == null ? 999 : order.get(a.key)) -
      (order.get(b.key) == null ? 999 : order.get(b.key)),
  );

  renderHead();
  rowsEl.textContent = '';
  const seen = new Set();
  for (const quote of quotes) {
    seen.add(quote.key);
    rowsEl.appendChild(renderRow(quote, state.meta.get(quote.key)));
  }
  // 已添加但行情缺失的代码：明确显示为缺失，不伪造数值
  for (const key of config.codes) {
    if (seen.has(key)) continue;
    const meta = state.meta.get(key);
    if (meta) rowsEl.appendChild(renderMissingRow(meta));
  }

  const hasRows = rowsEl.childElementCount > 0;
  emptyEl.style.display = hasRows ? 'none' : 'flex';
  gridEl.style.display = hasRows ? 'table' : 'none';
  if (!hasRows) renderEmpty(payload);

  const sources = new Set((payload.quotes || []).map((q) => q.source));
  const sourceText = sources.size ? [...sources].join('/') : '腾讯/新浪';
  setText(
    metaEl,
    `${sourceText} · ${payload.at ? timeOf(payload.at) : '—'} · ${config.codes.length} 只`,
  );

  setText(btnClickThrough, '⤢');
  btnClickThrough.classList.toggle('active', Boolean(config.clickThrough));

  reportHeight();
}

/* 内容驱动高度：顶栏 + 表头 + 行数 × 行高 + 面板上下内边距 */
function reportHeight() {
  const rows = rowsEl.childElementCount;
  const barH = barEl ? Math.round(barEl.getBoundingClientRect().height) || 18 : 18;
  const headH = rows > 0 && headRowEl
    ? Math.round(headRowEl.getBoundingClientRect().height) || 16
    : 16;
  const firstRow = rowsEl.querySelector('tr');
  const rowH = firstRow
    ? Math.round(firstRow.getBoundingClientRect().height) || FALLBACK_ROW_H
    : FALLBACK_ROW_H;
  const bodyH = rows > 0 ? rows * rowH : EMPTY_H;
  const desired = barH + headH + bodyH + PAD_V;
  window.nrDesktop.contentHeight(desired);
}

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

  window.nrDesktop.onQuotes((payload) => {
    state.payload = payload || state.payload;
    render();
  });
  window.nrDesktop.onConfig((config) => {
    const codesChanged =
      !state.config || (config.codes || []).join('|') !== (state.config.codes || []).join('|');
    state.config = config || state.config;
    if (codesChanged) {
      ensureMeta().then(render);
    } else {
      render();
    }
  });

  window.nrDesktop
    .getConfig()
    .then((config) => {
      state.config = config;
      return ensureMeta();
    })
    .then(render)
    .catch(() => render());

  window.nrDesktop.refresh().catch(() => {});
}

bind();

/* TEMP DEBUG */
document.addEventListener('mousemove', (e) => { document.title = 'mm:' + e.clientX + ',' + e.clientY; });
widgetEl.addEventListener('mouseenter', () => { document.title = 'enter'; });
widgetEl.addEventListener('mouseleave', () => { document.title = 'leave'; });
