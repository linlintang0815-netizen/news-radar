'use strict';

/**
 * 题材排行窗口渲染层。
 *
 * 数据全部来自主进程的题材排行引擎（window.nrDesktop.themeList / onTheme）：
 *   · 排序键是**锚定板块自身的涨幅**（boardPct），不是池内成分股均值 avgPct；
 *   · 缺值一律显示「—」，绝不用 0 / 占位假数据填满界面；
 *   · 行情全挂时主进程照样给出行（boardPct / avgPct 全 null），这里照画。
 * 本文件不抓数据、不做单位换算（changePct / avgPct / boardPct 都已是百分数）。
 */

(function () {
  const rowsEl = document.getElementById('themeRows');
  const emptyEl = document.getElementById('themeEmpty');
  const metaEl = document.getElementById('themeMeta');
  const stateEl = document.getElementById('themeState');
  const refreshBtn = document.getElementById('themeRefresh');

  let busy = false;
  let lastPayload = null;
  // 主进程每次计算都有递增 gen；小于已渲染 gen 的消息（迟到的 progress）直接丢弃。
  let lastGen = 0;

  const SORT_LABELS = {
    board: '板块自身涨幅',
    pct: '板块自身涨幅',
    count: '命中数',
  };

  const MATCH_LABELS = {
    coverage: '覆盖',
    exact: '精确',
    affix: '前后缀',
    miss: '未锚定',
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  function fmtTime(at) {
    if (!Number.isFinite(at) || at <= 0) return '—';
    const d = new Date(at);
    const now = new Date();
    const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return day === today ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  }

  /** quoteAt 是上游返回的 "YYYY-MM-DD HH:MM:SS"，是行情真实时间；跨天带日期。 */
  function fmtQuoteTime(quoteAt) {
    if (typeof quoteAt !== 'string') return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(quoteAt);
    if (!m) return '—';
    const [, y, mo, d, h, mi] = m;
    const now = new Date();
    const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    return `${y}-${mo}-${d}` === today ? `${h}:${mi}` : `${Number(mo)}-${Number(d)} ${h}:${mi}`;
  }

  /** 百分数原样显示（主进程已算好，禁止再 ×100）。缺失 → 「—」。 */
  function fmtPct(v) {
    return Number.isFinite(v) ? `${Number(v).toFixed(2)}%` : '—';
  }

  function clsFor(v) {
    if (!Number.isFinite(v)) return 'flat';
    if (v > 0) return 'up';
    if (v < 0) return 'down';
    return 'flat';
  }

  function td(text, className, title) {
    const cell = document.createElement('td');
    if (className) cell.className = className;
    cell.textContent = text;
    if (title) cell.title = title;
    return cell;
  }

  /** 每行最多直接显示 10 只领涨股；主进程给了 20 只，多出来的用 +N 提示。 */
  const TOP_LIMIT = 10;

  function renderRow(row, index) {
    const tr = document.createElement('tr');

    tr.appendChild(td(String(index + 1), 'num col-rank'));

    const name = document.createElement('td');
    name.className = 'col-name';
    name.textContent = row.name || row.id || '—';
    name.title = `${row.id || ''}｜池 ${row.stockCount == null ? '—' : row.stockCount} 只`
      + `｜已报价 ${row.pricedCount == null ? '—' : row.pricedCount} 只`
      + `｜池均等权 ${fmtPct(row.avgPct)}`;
    tr.appendChild(name);

    // 板块自身涨幅：这一列才是排序键。拿不到就是「—」（绝不拿 avgPct 冒充）。
    tr.appendChild(td(fmtPct(row.boardPct), `num col-board-pct ${clsFor(row.boardPct)}`,
      Number.isFinite(row.boardPct) ? `锚定板块今日涨幅 ${row.boardPct}%` : '没有锚定到板块涨幅'));

    const board = document.createElement('td');
    board.className = 'col-board';
    if (row.boardName) {
      const nm = document.createElement('span');
      nm.className = 'board-name';
      nm.textContent = row.boardName;
      board.appendChild(nm);
    } else {
      board.textContent = '—';
    }
    const match = document.createElement('span');
    match.className = `tag ${row.boardMatch === 'miss' ? 'miss' : row.boardMatch || ''}`;
    match.textContent = MATCH_LABELS[row.boardMatch] || row.boardMatch || '—';
    const anchor = row.boardAnchor === 'pool' ? '扩池板块'
      : row.boardAnchor === 'name' ? '同名板块'
        : row.boardAnchor === 'none' ? '未锚定' : '';
    board.title = `锚定板块：${row.boardName || '—'} ${fmtPct(row.boardPct)}`
      + `${anchor ? `｜${anchor}` : ''}`
      + `${Number.isFinite(row.boardConstituentCount) ? `｜成分 ${row.boardConstituentCount} 只` : ''}`;
    board.appendChild(match);
    tr.appendChild(board);

    // 领涨股：直接列出每只票的具体涨幅，不再只给 3 个会截断的 chip。
    const top = document.createElement('td');
    top.className = 'col-top';
    const chips = document.createElement('div');
    chips.className = 'chips';
    const list = Array.isArray(row.top) ? row.top : [];
    for (const s of list.slice(0, TOP_LIMIT)) {
      const chip = document.createElement('span');
      chip.className = `chip ${clsFor(s.changePct)}`;
      chip.textContent = `${s.name} ${fmtPct(s.changePct)}`;
      chip.title = `${s.code || ''} ${s.name}｜现价 ${s.price == null ? '—' : s.price}｜涨幅 ${fmtPct(s.changePct)}`;
      chips.appendChild(chip);
    }
    if (!chips.childElementCount) {
      chips.textContent = '—（无行情）';
    } else if (list.length > TOP_LIMIT) {
      const more = document.createElement('span');
      more.className = 'chip more';
      more.textContent = `+${list.length - TOP_LIMIT}`;
      chips.appendChild(more);
    }
    top.appendChild(chips);
    tr.appendChild(top);

    return tr;
  }

  function render(payload) {
    lastPayload = payload;
    const rows = payload && Array.isArray(payload.rows) ? payload.rows : [];
    rowsEl.textContent = '';
    const frag = document.createDocumentFragment();
    rows.forEach((row, i) => frag.appendChild(renderRow(row, i)));
    rowsEl.appendChild(frag);
    emptyEl.hidden = rows.length > 0;

    const bits = [];
    const sortLabel = SORT_LABELS[payload && payload.sort] || '板块自身涨幅';
    bits.push(`排序：${sortLabel}`);
    bits.push(`${rows.length} 个题材`);
    const anchored = rows.filter((r) => r.boardMatch !== 'miss').length;
    bits.push(`锚定板块 ${anchored}`);
    const withPct = rows.filter((r) => Number.isFinite(r.boardPct)).length;
    bits.push(`有板块涨幅 ${withPct}`);
    // payload.at 是题材池的构建时间（24h 缓存），不是行情时间；两个分开显示，避免把池时间误读成行情旧了。
    bits.push(`行情 ${fmtQuoteTime(payload && payload.quoteAt)}`);
    bits.push(`池 ${fmtTime(payload && payload.at)}`);
    if (payload && payload.snapshot) bits.push('休市快照');
    metaEl.textContent = bits.join(' · ');

    if (!payload) {
      stateEl.textContent = '暂无数据';
      return;
    }
    if (payload.ok === false) {
      const code = payload.code || 'ERROR';
      if (rows.length) stateEl.textContent = `行情不可用（${code}）· 已显示行，缺失为「—」`;
      else stateEl.textContent = `${code === 'BOARDS_MEMBERS_MISSING' || payload.needBoardsRefresh
        ? '板块成分股缓存缺失或过期，请先在「板块」窗口刷新'
        : `读取失败（${code}）`}`;
      return;
    }
    const errs = Array.isArray(payload.errors) && payload.errors.length ? ` · ${payload.errors.length} 个批次异常` : '';
    stateEl.textContent = `行情正常 · ${payload.phase || ''}${errs}`;
  }

  async function load(force) {
    if (busy) return;
    busy = true;
    refreshBtn.disabled = true;
    stateEl.textContent = force ? '重算中…' : '加载中…';
    try {
      const res = await window.nrDesktop.themeList({ force: !!force });
      render(res && res.payload ? res.payload : res);
    } catch (err) {
      rowsEl.textContent = '';
      emptyEl.hidden = false;
      stateEl.textContent = `读取失败：${(err && err.message) || err}`;
    } finally {
      busy = false;
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => load(true));

  if (window.nrDesktop && typeof window.nrDesktop.onTheme === 'function') {
    window.nrDesktop.onTheme((payload) => {
      if (!payload) return;
      const gen = Number(payload.gen) || 0;
      if (gen && gen < lastGen) return; // 迟到的旧一代消息，忽略
      if (gen) lastGen = gen;
      if (payload.type === 'progress') {
        stateEl.textContent = `构建中… 已报价 ${payload.done || 0}/${payload.codes || 0}（${payload.batches || 0} 批）`;
        return;
      }
      render(payload);
    });
  }

  load(false);
})();
