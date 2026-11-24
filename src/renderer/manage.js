'use strict';

/* 管理窗口：搜索代码表 + 添加 / 删除自选。搜索在主进程完成（零依赖打分）。 */

const input = document.getElementById('q');
const resultPane = document.getElementById('results');
const resultList = document.getElementById('resultList');
const resultCount = document.getElementById('resultCount');
const watchList = document.getElementById('watchList');
const watchCount = document.getElementById('watchCount');
const watchAllBtn = document.getElementById('watch-all');
const watchNoneBtn = document.getElementById('watch-none');
const colList = document.getElementById('col-list');
const floatMaxRowsInput = document.getElementById('float-max-rows');
const floatPagingSelect = document.getElementById('float-paging');
const floatPageIntervalInput = document.getElementById('float-page-interval');
const settingBoxes = Array.from(document.querySelectorAll('#settings input[data-setting]'));
const bgInputs = Array.from(document.querySelectorAll('#settings input[data-bg]'));
const fontSizeSelect = document.getElementById('font-size');
const themeSelect = document.getElementById('theme-select');

/* 与 app.js 保持同一份指标表（两个渲染进程各自独立，无法共享模块）。
 * profit（浮盈）与 kline（迷你图）本轮未做。 */
const METRIC_DEFS = [
  { id: 'name', label: '名称' },
  { id: 'price', label: '现价' },
  { id: 'change', label: '涨跌' },
  { id: 'changePct', label: '涨幅' },
  { id: 'b1s1', label: '买一/卖一' },
  { id: 'commi', label: '委比' },
  { id: 'volume', label: '成交量' },
  { id: 'amount', label: '成交额' },
  { id: 'average', label: '均值' },
  { id: 'volumeRatio', label: '量比' },
];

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
  // 完整信息放 tooltip；行内只显示代码，保证名称不会被挤成两行。
  nm.title = `${record.name || record.key} · ${marketTag(record.market)} ${record.code} · ${record.type || ''}`;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = record.code || '';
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

/* 搜索结果是浮层：只在真正搜的时候浮出，别一直占着自选列表的位置。 */
function setResultsOpen(open) {
  if (resultPane) resultPane.classList.toggle('show', Boolean(open));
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

/*
 * 逐只可见性（与 app.js 同一语义，两个渲染进程各自实现）：
 * visibleCodes == null → 全部可见；数组 → 白名单。顺序跟随 codes。
 */
function visibleList() {
  const cfg = state.config || {};
  const codes = Array.isArray(cfg.codes) ? cfg.codes : [];
  if (!Array.isArray(cfg.visibleCodes)) return codes.slice();
  const allowed = new Set(cfg.visibleCodes);
  return codes.filter((key) => allowed.has(key));
}

function renderWatch() {
  watchList.textContent = '';
  const codes = state.config.codes || [];
  const shown = visibleList();
  const shownSet = new Set(shown);
  setText(
    watchCount,
    codes.length ? `显示 ${shown.length} / 共 ${codes.length}` : '',
  );
  if (!codes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-block';
    empty.textContent = '还没有自选，在上方搜索框添加';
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
    const item = makeItem(meta, {
      price: state.quotes.get(key) || null,
      action: { label: '✕ 删除', className: 'del', handler: (rec) => removeCode(rec.key) },
    });
    // 行首复选框：勾选 = 浮窗显示。放在 .tag 之前，保持「最左」位置。
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'watch-vis';
    box.checked = shownSet.has(key);
    box.title = shownSet.has(key) ? '浮窗中显示（点击隐藏）' : '浮窗中隐藏（点击显示）';
    box.setAttribute('aria-label', `浮窗显示 ${meta.name || key}`);
    box.addEventListener('click', (event) => event.stopPropagation());
    box.addEventListener('change', () => toggleVisible(key, box.checked));
    item.insertBefore(box, item.firstChild);
    watchList.appendChild(item);
  }
}

function currentColumns() {
  const columns =
    state.config && Array.isArray(state.config.columns) && state.config.columns.length
      ? state.config.columns.slice()
      : ['name', 'price', 'changePct'];
  return columns;
}

function renderColumns() {
  if (!colList) return;
  const columns = currentColumns();
  colList.textContent = '';
  METRIC_DEFS.forEach((def, index) => {
    const item = document.createElement('label');
    item.className = 'chk col-item';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = def.id;
    box.checked = columns.includes(def.id);
    box.addEventListener('change', () => saveColumns(columnsFromBoxes()));

    const text = document.createElement('span');
    text.textContent = def.label;

    const order = document.createElement('span');
    order.className = 'col-order';
    // 名称列固定第一（与 config-store.sanitizeColumns 一致），不给移动按钮
    const pos = columns.indexOf(def.id);
    const canMove = def.id !== 'name' && pos >= 0;
    const up = document.createElement('button');
    up.type = 'button';
    up.textContent = '↑';
    up.title = '上移';
    up.disabled = !canMove || pos === 0;
    up.addEventListener('click', (event) => {
      event.preventDefault();
      moveColumn(pos, -1);
    });
    const down = document.createElement('button');
    down.type = 'button';
    down.textContent = '↓';
    down.title = '下移';
    down.disabled = !canMove || pos >= columns.length - 1;
    down.addEventListener('click', (event) => {
      event.preventDefault();
      moveColumn(pos, 1);
    });

    order.appendChild(up);
    order.appendChild(down);
    item.appendChild(box);
    item.appendChild(text);
    item.appendChild(order);
    colList.appendChild(item);
  });
}

function columnsFromBoxes() {
  // 必须按「当前配置顺序」输出，不能按 DOM（METRIC_DEFS）顺序，
  // 否则勾选任意一列会把用户排的顺序打回声明顺序。
  const checked = new Set(
    Array.from(colList.querySelectorAll('input[type="checkbox"]'))
      .filter((box) => box.checked)
      .map((box) => box.value),
  );
  const ordered = currentColumns().filter((id) => checked.has(id));
  for (const id of checked) {
    if (!ordered.includes(id)) ordered.push(id); // 新勾选项追加到末尾
  }
  return ordered;
}

function saveColumns(next) {
  const cols = next.slice();
  // 名称列必选且在首位；至少保留两列，避免表格退化成一条竖线
  if (!cols.includes('name')) cols.unshift('name');
  if (cols.length < 2) cols.push('price');
  window.nrDesktop
    .setConfig({ columns: cols.slice(0, METRIC_DEFS.length) })
    .then((config) => {
      state.config = config || state.config;
      renderSettings();
    })
    .catch(() => {});
}

function moveColumn(index, dir) {
  const cols = currentColumns();
  const to = index + dir;
  if (to < 0 || to >= cols.length) return;
  if (cols[index] === 'name' || cols[to] === 'name') return; // 名称固定首位
  const [item] = cols.splice(index, 1);
  cols.splice(to, 0, item);
  saveColumns(cols);
}

/* 外观设置：市场标签 / 统一颜色 / 网格线 / 字号 / 面板底色 */
function renderSettings() {
  renderColumns();
  const cfg = state.config || {};
  for (const box of settingBoxes) {
    box.checked = Boolean(cfg[box.dataset.setting]);
  }
  if (fontSizeSelect) fontSizeSelect.value = String(cfg.fontSize || 12);
  if (themeSelect) themeSelect.value = cfg.theme || 'blue';
  if (floatMaxRowsInput) {
    floatMaxRowsInput.value = String(cfg.floatMaxRows == null ? 3 : cfg.floatMaxRows);
  }
  if (floatPagingSelect) floatPagingSelect.value = cfg.floatPaging || 'manual';
  if (floatPageIntervalInput) {
    floatPageIntervalInput.value = String(cfg.floatPageInterval == null ? 5 : cfg.floatPageInterval);
  }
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

  if (themeSelect) {
    themeSelect.addEventListener('change', () => {
      window.nrDesktop
        .setConfig({ theme: themeSelect.value })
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

function bindFloatSettings() {
  const number = (input, key, min, max) => {
    if (!input) return;
    input.addEventListener('change', () => {
      const raw = Number(input.value);
      const value = Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.round(raw))) : null;
      window.nrDesktop
        .setConfig({ [key]: value })
        .then((config) => {
          state.config = config || state.config;
          renderSettings();
        })
        .catch(() => {});
    });
  };
  number(floatMaxRowsInput, 'floatMaxRows', 0, 20);
  number(floatPageIntervalInput, 'floatPageInterval', 1, 60);

  if (floatPagingSelect) {
    floatPagingSelect.addEventListener('change', () => {
      window.nrDesktop
        .setConfig({ floatPaging: floatPagingSelect.value })
        .then((config) => {
          state.config = config || state.config;
          renderSettings();
        })
        .catch(() => {});
    });
  }
}

/* 逐只显示/隐藏：null=全部可见，数组=白名单，[]=全不选。 */
function saveVisible(next) {
  window.nrDesktop
    .setConfig({ visibleCodes: next })
    .then((config) => {
      state.config = config || state.config;
      renderWatch();
    })
    .catch(() => {});
}

function toggleVisible(key, checked) {
  const cfg = state.config || {};
  const codes = Array.isArray(cfg.codes) ? cfg.codes : [];
  let next;
  if (!Array.isArray(cfg.visibleCodes)) {
    // 当前是「全部可见」：取消勾选必须把白名单实体化（否则关掉一个等于全关）
    next = checked ? null : codes.filter((c) => c !== key);
  } else {
    const allowed = new Set(cfg.visibleCodes);
    if (checked) allowed.add(key);
    else allowed.delete(key);
    next = [...allowed];
  }
  saveVisible(next);
}

function selectAllVisible() {
  saveVisible(null); // null 的语义就是「全部可见」，不必写出 104 项数组
}

function selectNoVisible() {
  saveVisible([]);
}

function addCode(key) {
  const cfg = state.config || { codes: [] };
  const codes = cfg.codes || [];
  if (codes.includes(key)) return;
  const patch = { codes: [...codes, key] };
  // 新加的票默认显示；已有白名单时同步追加，避免新票在浮窗里看不见
  if (Array.isArray(cfg.visibleCodes)) patch.visibleCodes = [...cfg.visibleCodes, key];
  window.nrDesktop
    .setConfig(patch)
    .then((config) => {
      state.config = config;
      renderWatch();
      renderResults();
    })
    .catch(() => {});
}

function removeCode(key) {
  const cfg = state.config || { codes: [] };
  const codes = (cfg.codes || []).filter((c) => c !== key);
  const patch = { codes };
  // 删除后清理它的可见记录，避免白名单里留下无效代码
  if (Array.isArray(cfg.visibleCodes)) {
    patch.visibleCodes = cfg.visibleCodes.filter((c) => c !== key);
  }
  window.nrDesktop
    .setConfig(patch)
    .then((config) => {
      state.config = config;
      renderWatch();
      renderResults();
    })
    .catch(() => {});
}

function runSearch(query) {
  const text = String(query == null ? '' : query).trim();
  setResultsOpen(Boolean(text));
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
  bindFloatSettings();
  bindAppearanceSettings();
  if (watchAllBtn) watchAllBtn.addEventListener('click', selectAllVisible);
  if (watchNoneBtn) watchNoneBtn.addEventListener('click', selectNoVisible);
  input.addEventListener('input', () => {
    if (state.debounce) clearTimeout(state.debounce);
    state.debounce = setTimeout(() => runSearch(input.value), 90);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      if (state.debounce) clearTimeout(state.debounce);
      runSearch(input.value);
    } else if (event.key === 'Escape') {
      setResultsOpen(false);
      input.blur();
    }
  });
  // 点搜索框和浮层以外的地方收起结果（浮层本身保留，方便连续添加多只）
  document.addEventListener('click', (event) => {
    const wrap = input.parentElement;
    if (wrap && !wrap.contains(event.target)) setResultsOpen(false);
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
