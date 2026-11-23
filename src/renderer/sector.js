'use strict';

/**
 * 板块窗口渲染层。
 *
 * 数据全部来自主进程的板块引擎（window.nrDesktop.sectorList / onSector）。
 * 这里只做显示，不做任何抓取，也不做任何「兜底」：
 * 缺值一律显示「—」，绝不用 0 / 占位假数据填满界面。
 */

(function () {
  const tabsEl = document.getElementById('sectorTabs');
  const metaEl = document.getElementById('sectorMeta');
  const rowsEl = document.getElementById('sectorRows');
  const stateEl = document.getElementById('sectorState');
  const refreshBtn = document.getElementById('sectorRefresh');

  let busy = false;
  let activeKind = 'industry';
  let lastPayload = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  /** 时间戳 → HH:mm（跨天 MM-DD HH:mm）。缺失 → 「—」。 */
  function fmtTime(at) {
    if (!Number.isFinite(at) || at <= 0) return '—';
    const d = new Date(at);
    const now = new Date();
    const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return day === today ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  }

  /** 缺失一律「—」。 */
  function fmtPct(v) {
    return Number.isFinite(v) ? `${Number(v).toFixed(2)}%` : '—';
  }

  /** 金额：绝对值 ≥1 亿用「亿」，否则用「万」。缺失 → 「—」。 */
  function fmtMoney(v) {
    if (!Number.isFinite(v)) return '—';
    const sign = v > 0 ? '+' : v < 0 ? '' : '';
    const abs = Math.abs(v);
    if (abs >= 1e8) return `${sign}${(v / 1e8).toFixed(2)}亿`;
    if (abs >= 1e4) return `${sign}${(v / 1e4).toFixed(0)}万`;
    return `${sign}${v.toFixed(0)}`;
  }

  function fmtInt(v) {
    return Number.isFinite(v) ? String(Math.round(v)) : '—';
  }

  /** 强度 0..1 → 百分比；null → 「—」。 */
  function fmtStrength(v) {
    return Number.isFinite(v) ? `${(v * 100).toFixed(0)}` : '—';
  }

  function clsFor(v) {
    if (!Number.isFinite(v)) return 'flat';
    if (v > 0) return 'up';
    if (v < 0) return 'down';
    return 'flat';
  }

  function fundHint(row) {
    if (row.fundMissing) return '主力净额：本源未覆盖（—）';
    if (row.fundSource === 'tencent-board') return '主力净额：腾讯板块资金流';
    if (row.fundSource === 'ths-member-sum') return '主力净额：成分股聚合（同花顺）';
    return '主力净额：—';
  }

  function renderTabs(tabs) {
    tabsEl.textContent = '';
    for (const tab of tabs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sector-tab' + (tab.key === activeKind ? ' active' : '');
      b.textContent = `${tab.title} ${tab.count}`;
      b.title = `${tab.title}：${tab.count} 个板块，${tab.fundMissing} 个无资金流`;
      b.addEventListener('click', () => {
        activeKind = tab.key;
        render(lastPayload);
      });
      tabsEl.appendChild(b);
    }
  }

  function renderMeta(payload) {
    const bits = [];
    bits.push(`更新时间 ${fmtTime(payload.at)}`);
    bits.push(payload.marketStale ? '休市快照（涨速不参与打分）' : '盘中');
    const fund = payload.fund || {};
    bits.push(fund.count ? `个股资金流 ${fund.count} 只` : '个股资金流 未取到');
    const members = payload.members || {};
    bits.push(members.sectors ? `成分股 ${members.sectors} 板块（${members.source}）` : '成分股 未取到');
    if (!payload.tokenOk) bits.push('未配置 A4 token（已降级）');
    metaEl.textContent = bits.join(' · ');
  }

  function renderRow(row) {
    const tr = document.createElement('tr');
    if (row.fundMissing) tr.className = 'is-missing';

    const rank = document.createElement('td');
    rank.className = 'col-rank';
    rank.textContent = fmtInt(row.rank);
    tr.appendChild(rank);

    const name = document.createElement('td');
    name.className = 'col-name';
    const nameText = document.createElement('span');
    nameText.className = 'sector-name';
    nameText.textContent = row.name || '—';
    name.appendChild(nameText);
    if (row.leadingName) {
      const lead = document.createElement('span');
      lead.className = 'sector-lead';
      lead.textContent = `${row.leadingName} ${fmtPct(row.leadingChangePct)}`;
      lead.title = '领涨股';
      name.appendChild(lead);
    }
    tr.appendChild(name);

    const change = document.createElement('td');
    change.className = `num ${clsFor(row.changePct)}`;
    change.textContent = fmtPct(row.changePct);
    tr.appendChild(change);

    const inflow = document.createElement('td');
    inflow.className = `num ${clsFor(row.mainNetInflow)}`;
    inflow.textContent = fmtMoney(row.mainNetInflow);
    inflow.title = fundHint(row);
    tr.appendChild(inflow);

    const amount = document.createElement('td');
    amount.className = 'num';
    amount.textContent = fmtMoney(row.amount);
    tr.appendChild(amount);

    const limit = document.createElement('td');
    limit.className = 'num';
    limit.textContent = fmtInt(row.limitUpCount);
    tr.appendChild(limit);

    const strength = document.createElement('td');
    strength.className = 'num col-strength';
    const bar = document.createElement('div');
    bar.className = 'strength-bar';
    const fill = document.createElement('div');
    fill.className = 'strength-fill';
    if (Number.isFinite(row.strength)) fill.style.width = `${Math.round(row.strength * 100)}%`;
    bar.appendChild(fill);
    strength.appendChild(bar);
    const sText = document.createElement('span');
    sText.className = 'strength-text';
    sText.textContent = fmtStrength(row.strength);
    strength.appendChild(sText);
    strength.title = row.heatMissing && row.heatMissing.length ? `热度缺失维：${row.heatMissing.join('、')}` : '';
    tr.appendChild(strength);

    return tr;
  }

  function render(payload) {
    lastPayload = payload;
    if (!payload || !Array.isArray(payload.tabs)) {
      rowsEl.textContent = '';
      stateEl.textContent = '—';
      return;
    }
    renderTabs(payload.tabs);
    renderMeta(payload);

    const tab = payload.tabs.find((t) => t.key === activeKind) || payload.tabs[0];
    rowsEl.textContent = '';
    if (!tab) {
      stateEl.textContent = '暂无板块数据';
      return;
    }
    if (!tab.rows.length) {
      stateEl.textContent = `${tab.title}榜暂无数据`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const row of tab.rows) frag.appendChild(renderRow(row));
    rowsEl.appendChild(frag);

    const st = payload.status || {};
    const bits = [`${tab.title} ${tab.rows.length} 个`, `${fmtTime(tab.at)}`];
    if (tab.fundMissing) bits.push(`${tab.fundMissing} 个无资金流`);
    if (tab.memberSum) bits.push(`${tab.memberSum} 个成分股聚合`);
    if (st.pollCount) bits.push(`已轮询 ${st.pollCount} 次`);
    if (st.lastError) bits.push(`最近错误：${st.lastError}`);
    stateEl.textContent = bits.join(' · ');
  }

  async function load(force) {
    if (busy) return;
    busy = true;
    refreshBtn.disabled = true;
    try {
      const payload = await window.nrDesktop.sectorList({ limit: 200, kind: activeKind, force: !!force });
      render(payload && payload.payload ? payload.payload : payload);
    } catch (err) {
      rowsEl.textContent = '';
      stateEl.textContent = `读取失败：${(err && err.message) || err}`;
    } finally {
      busy = false;
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => load(true));

  if (window.nrDesktop && typeof window.nrDesktop.onSector === 'function') {
    window.nrDesktop.onSector((payload) => render(payload));
  }

  load(false);
})();
