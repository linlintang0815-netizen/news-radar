'use strict';

/* 管理窗口：搜索代码表 + 添加 / 删除自选。搜索在主进程完成（零依赖打分）。 */

const input = document.getElementById('q');
const resultList = document.getElementById('resultList');
const resultCount = document.getElementById('resultCount');
const watchList = document.getElementById('watchList');
const watchCount = document.getElementById('watchCount');
const colBoxes = Array.from(document.querySelectorAll('#settings input[data-col]'));
const settingBoxes = Array.from(document.querySelectorAll('#settings input[data-setting]'));
const bgInputs = Array.from(document.querySelectorAll('#settings input[data-bg]'));
const fontSizeSelect = document.getElementById('font-size');

const state = {
  config: { codes: [] },
  results: { items: [], total: 0 },
  meta: new Map(),
  quotes: new Map(),
  debounce: null,
};

function loadMeta(codes) {
  return window.nrDesktop
    .lookupCodes(codes || [])
    .then((list) => {
      state.meta = new Map((list || []).map((r) => [r.key, r]));
    })
    .catch(() => {});
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function marketTag(market) {
  const map = { sh: 'SH', sz: 'SZ', bj: 'BJ', hk: 'HK', us: 'US', gb: 'GL' };
  return map[market] || (market || '').toUpperCase();
}

function toneClass(value) {
  if (value == null) return 'flat';
  if (value > 0) return 'up';
  if (value < 0) return 'down';
  return 'flat';
}

function formatPrice(value) {
  return value == null ? '—' : Number(value).toFixed(2);
}

function formatPercent(value) {
  if (value == null) return '—';
  const n = Number(value);
  return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
}

function makeItem(record, options) {
  const item = document.createElement('div');
  item.className = 'item' + (options && options.disabled ? ' disabled' : '');
  item.dataset.key = record.key;

  const main = document.createElement('div');
  main.className = 'main';
  const nm = document.createElement('div');
  nm.className = 'nm';
  nm.textContent = record.name || record.key;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = `${marketTag(record.market)} ${record.code} · ${record.type || ''}`;
  main.appendChild(nm);
  main.appendChild(sub);

  const tag = document.createElement('span');
  tag.className = 'tag m-' + String(record.market || '');
  tag.textContent = record.abbr || '';
  if (!record.abbr) tag.style.display = 'none';

  item.appendChild(tag);
  item.appendChild(main);

  if (options && options.price) {
    const quote = options.price;
    const price = document.createElement('div');
    price.className = 'price';
    const p = document.createElement('div');
    p.className = toneClass(quote.change);
    p.textContent = formatPrice(quote.price);
    const pct = document.createElement('span');
    pct.className = 'pct ' + toneClass(quote.changePct);
    pct.textContent = formatPercent(quote.changePct);
    price.appendChild(p);
    price.appendChild(pct);
    item.appendChild(price);
  }

  if (options && options.action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = options.action.className || 'del';
    btn.textContent = options.action.label;
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      options.action.handler(record);
    });
    item.appendChild(btn);
  }

  if (!options || !options.disabled) {
    item.addEventListener('click', () => {
      if (options && options.onSelect) options.onSelect(record);
    });
  }
  return item;
}

function renderResults() {
  resultList.textContent = '';
  const items = state.results.items || [];
  setText(resultCount, state.results.total ? `${state.results.total} 条` : '');
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-block';
    empty.textContent = input.value.trim() ? '没有匹配的代码' : '输入代码 / 名称 / 拼音首字母开始搜索';
    resultList.appendChild(empty);
    return;
  }
  const watch = new Set(state.config.codes || []);
  for (const record of items) {
    const added = watch.has(record.key);
    resultList.appendChild(
      makeItem(record, {
        disabled: added,
        price: state.quotes.get(record.key) || null,
        action: added
          ? { label: '✓ 已添加', className: 'del', handler: () => {} }
          : { label: '＋ 添加', className: 'del', handler: (rec) => addCode(rec.key) },
      }),
    );
  }
}

function renderWatch() {
  watchList.textContent = '';
  const codes = state.config.codes || [];
  setText(watchCount, codes.length ? `${codes.length} 只` : '');
  if (!codes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-block';
    empty.textContent = '还没有自选，从左侧搜索并添加';
    watchList.appendChild(empty);
    return;
  }
  for (const key of codes) {
    const meta =
      state.meta.get(key) ||
      (state.results.items || []).find((r) => r.key === key) || {
        key,
        code: '',
        market: '',
        type: '',
        name: key,
        abbr: '',
      };
    watchList.appendChild(
      makeItem(meta, {
        price: state.quotes.get(key) || null,
        action: { label: '✕ 删除', className: 'del', handler: (rec) => removeCode(rec.key) },
      }),
    );
  }
}

function renderColumns() {
  const columns = (state.config && state.config.columns) || ['name', 'price', 'changePct'];
  for (const box of colBoxes) {
    box.checked = columns.includes(box.value);
  }
}

/* 外观设置：市场标签 / 统一颜色 / 网格线 / 字号 / 面板底色 */
function renderSettings() {
  renderColumns();
  const cfg = state.config || {};
  for (const box of settingBoxes) {
    box.checked = Boolean(cfg[box.dataset.setting]);
  }
  if (fontSizeSelect) fontSizeSelect.value = String(cfg.fontSize || 12);
  const bg = cfg.panelBg || { r: 0, g: 0, b: 0, a: 191 };
  for (const input of bgInputs) {
    const key = input.dataset.bg;
    if (input.value !== String(bg[key])) input.value = String(bg[key]);
  }
}

function bindAppearanceSettings() {
  for (const box of settingBoxes) {
    box.addEventListener('change', () => {
      window.nrDesktop
        .setConfig({ [box.dataset.setting]: box.checked })
        .then((config) => {
          state.config = config || state.config;
          renderSettings();
        })
        .catch(() => {});
    });
  }

  if (fontSizeSelect) {
    fontSizeSelect.addEventListener('change', () => {
      window.nrDesktop
        .setConfig({ fontSize: Number(fontSizeSelect.value) })
        .then((config) => {
          state.config = config || state.config;
          renderSettings();
        })
        .catch(() => {});
    });
  }

  for (const input of bgInputs) {
    input.addEventListener('change', () => {
      const bg = {};
      for (const item of bgInputs) bg[item.dataset.bg] = Number(item.value);
      window.nrDesktop
        .setConfig({ panelBg: bg })
        .then((config) => {
          state.config = config || state.config;
          renderSettings();
        })
        .catch(() => {});
    });
  }
}

function bindColumnSettings() {
  for (const box of colBoxes) {
    box.addEventListener('change', () => {
      const picked = colBoxes.filter((b) => b.checked).map((b) => b.value);
      // 名称列必选，否则整行没有主体；至少保留两列，避免表格退化成一条竖线
      if (!picked.includes('name')) picked.unshift('name');
      if (picked.length < 2) {
        const price = colBoxes.find((b) => b.value === 'price');
        if (price) {
          price.checked = true;
          picked.push('price');
        }
      }
      window.nrDesktop
        .setConfig({ columns: picked })
        .then((config) => {
          state.config = config || state.config;
          renderColumns();
        })
        .catch(() => {});
    });
  }
}

function addCode(key) {
  const codes = state.config.codes || [];
  if (codes.includes(key)) return;
  window.nrDesktop
    .setConfig({ codes: [...codes, key] })
    .then((config) => {
      state.config = config;
      renderWatch();
      renderResults();
    })
    .catch(() => {});
}

function removeCode(key) {
  const codes = (state.config.codes || []).filter((c) => c !== key);
  window.nrDesktop
    .setConfig({ codes })
    .then((config) => {
      state.config = config;
      renderWatch();
      renderResults();
    })
    .catch(() => {});
}

function runSearch(query) {
  const text = String(query == null ? '' : query).trim();
  return window.nrDesktop
    .searchCodes(text, 80)
    .then((result) => {
      state.results = { items: (result && result.items) || [], total: (result && result.total) || 0 };
      renderResults();
      return state.results;
    })
    .catch(() => {
      state.results = { items: [], total: 0 };
      renderResults();
      return state.results;
    });
}

function bind() {
  bindColumnSettings();
  bindAppearanceSettings();
  input.addEventListener('input', () => {
    if (state.debounce) clearTimeout(state.debounce);
    state.debounce = setTimeout(() => runSearch(input.value), 90);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      if (state.debounce) clearTimeout(state.debounce);
      runSearch(input.value);
    }
  });

  window.nrDesktop.onConfig((config) => {
    const codesChanged = !state.config || (config.codes || []).join('|') !== (state.config.codes || []).join('|');
    state.config = config || state.config;
    renderSettings();
    if (codesChanged) {
      loadMeta(state.config.codes).then(() => {
        renderWatch();
        renderResults();
      });
    } else {
      renderWatch();
      renderResults();
    }
  });
  window.nrDesktop.onQuotes((payload) => {
    state.quotes = new Map(((payload && payload.quotes) || []).map((q) => [q.key, q]));
    renderWatch();
    renderResults();
  });

  window.nrDesktop
    .getConfig()
    .then((config) => {
      state.config = config || state.config;
      renderSettings();
      renderWatch();
      return window.nrDesktop.lookupCodes(state.config.codes || []);
    })
    .then((list) => {
      // 自选的元数据补进缓存，保证删除前名称可见
      state.meta = new Map((list || []).map((r) => [r.key, r]));
      renderWatch();
    })
    .catch(() => {});

  window.nrDesktop.refresh().catch(() => {});

  // 截图脚本用：设置搜索词并等待结果渲染完成
  window.__nrCaptureSearch = async (query) => {
    input.value = String(query == null ? '' : query);
    const result = await runSearch(input.value);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return result.total;
  };
}

bind();
