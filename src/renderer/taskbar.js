'use strict';

/* 任务栏行情条渲染进程：数据由主进程推送（不自己发请求）。
 * 定位由主进程根据 screen 的 bounds / workArea 计算，这里只负责把内容横排，
 * 贴左 / 右边时用 CSS 旋转 90° 保持文字横向可读。 */

const root = document.getElementById('taskbar');
const track = document.getElementById('track');

const state = {
  config: null,
  edge: 'bottom',
  payload: { quotes: [], at: null, error: null, missing: [] },
  marquee: null,
  baseHtml: '',
};

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function tone(value) {
  if (value == null) return 'flat';
  if (value > 0) return 'up';
  if (value < 0) return 'down';
  return 'flat';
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

/**
 * 与浮窗同口径：显示行情自带时间，跨天带日期前缀。
 * 周末 / 节假日没有新行情时，不会再拿拉取时刻冒充行情时间。
 */
function quoteClockOf(payload) {
  const raw = payload && (payload.dataAt || payload.at);
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) return clock;
  const date =
    d.getFullYear() === today.getFullYear()
      ? `${p(d.getMonth() + 1)}-${p(d.getDate())}`
      : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${date} ${clock}`;
}

function makeItem(quote) {
  const item = document.createElement('div');
  item.className = 'tk-item';
  item.dataset.key = quote.key;

  const name = document.createElement('span');
  name.className = 'tk-name';
  name.textContent = quote.name || quote.code || quote.key;

  const price = document.createElement('span');
  price.className = 'tk-price';
  price.textContent = formatPrice(quote.price);

  const pct = document.createElement('span');
  pct.className = 'tk-pct ' + tone(quote.changePct);
  pct.textContent = formatPercent(quote.changePct);

  item.appendChild(name);
  item.appendChild(price);
  item.appendChild(pct);
  return item;
}

function makeNote(text, isError) {
  const note = document.createElement('div');
  note.className = 'tk-note' + (isError ? ' error' : '');
  note.textContent = text;
  return note;
}

/* 与浮窗共用同一套 token：面板底色、字号、条内 padding */
function applyTokens() {
  const cfg = state.config || {};
  const bg = cfg.panelBg || { r: 0, g: 0, b: 0, a: 191 };
  const alpha = Math.round((Number(bg.a) || 0) / 255 * 1000) / 1000;
  root.style.setProperty('--panel-bg', `rgba(${bg.r}, ${bg.g}, ${bg.b}, ${alpha})`);

  const size = Number(cfg.fontSize) || 12;
  root.style.setProperty('--font-size', `${size}px`);

  // StockWidget ui/floating/taskbar.py:43 padding = max(2, round(5 * scale))
  const scale = window.devicePixelRatio || 1;
  root.style.setProperty('--tk-pad', `${Math.max(2, Math.round(5 * scale))}px`);
}

function render() {
  const tb = (state.config && state.config.taskbar) || {};
  const edge = state.edge || tb.edge || 'bottom';
  root.className = 'edge-' + edge;
  applyTokens();

  track.textContent = '';
  const quotes = (state.payload && state.payload.quotes) || [];
  if (!quotes.length) {
    track.appendChild(
      makeNote(state.payload.error ? `⚠ ${state.payload.error}` : '暂无行情', Boolean(state.payload.error)),
    );
  } else {
    for (const quote of quotes) track.appendChild(makeItem(quote));
    const tail = document.createElement('div');
    tail.className = 'tk-note';
    setText(tail, quoteClockOf(state.payload));
    track.appendChild(tail);
  }
  requestAnimationFrame(updateMarquee);
}

function updateMarquee() {
  if (state.marquee) {
    state.marquee.cancel();
    state.marquee = null;
  }
  const viewport = track.parentElement;
  if (!viewport) return;

  // 先还原成单份内容再量宽，避免重复复制导致滚动的是一份的长度
  track.innerHTML = state.baseHtml || track.innerHTML;
  state.baseHtml = track.innerHTML;

  const tb = (state.config && state.config.taskbar) || {};
  if (tb.scroll === false) {
    track.style.transform = '';
    return;
  }
  const overflow = track.scrollWidth - viewport.clientWidth;
  if (overflow <= 4) {
    track.style.transform = '';
    return;
  }
  track.innerHTML = state.baseHtml + state.baseHtml;
  const half = track.scrollWidth / 2;
  const duration = Math.max(8000, Math.min(32000, half * 40));
  state.marquee = track.animate(
    [{ transform: 'translateX(0px)' }, { transform: `translateX(${-half}px)` }],
    { duration, iterations: Infinity, easing: 'linear' },
  );
}

window.nrDesktop.onTaskbar((message) => {
  if (!message) return;
  state.config = message.config || state.config;
  state.edge = message.edge || state.edge;
  state.payload = {
    quotes: message.quotes || [],
    at: message.at,
    error: message.error,
    missing: message.missing || [],
  };
  render();
});

window.addEventListener('resize', updateMarquee);
