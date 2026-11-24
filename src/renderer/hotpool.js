'use strict';

/**
 * 热点池窗口渲染层。
 *
 * 数据来源全部在主进程（hotpool-engine.js）：窗口只拿合并快照，不再自己发请求。
 * 四个菜单入口（热点池 / 连板梯队 / 龙虎榜 / 情绪）共用这一个窗口，只切 tab。
 *
 * 铁律：缺失一律显示「—」，绝不 0 兜底；score 为 null 就不显示分数。
 */
(function () {
  const tabsEl = document.getElementById('hotpoolTabs');
  const metaEl = document.getElementById('hotpoolMeta');
  const bodyEl = document.getElementById('hotpoolBody');
  const stateEl = document.getElementById('hotpoolState');
  const refreshBtn = document.getElementById('hotpoolRefresh');

  const TABS = [
    { key: 'pool', label: '热点池' },
    { key: 'ladder', label: '连板梯队' },
    { key: 'billboard', label: '龙虎榜' },
    { key: 'sentiment', label: '情绪' },
  ];

  const DIM_LABELS = {
    up: '上涨家数',
    down: '下跌家数',
    limitUp: '涨停家数',
    broken: '炸板家数',
    maxBoard: '最高连板',
  };

  const POOL_HEAD = [
    { label: '#', cls: 'num' },
    { label: '名称', cls: 'name' },
    { label: '连板', cls: 'num' },
    { label: '涨幅', cls: 'num' },
    { label: '首封', cls: 'num' },
    { label: '封单额', cls: 'num' },
    { label: '成交额', cls: 'num' },
    { label: '行业', cls: 'name' },
    { label: '概念', cls: 'name' },
    { label: '标签', cls: 'name' },
  ];

  const BILLBOARD_HEAD = [
    { label: '代码', cls: 'name bb-col-code' },
    { label: '名称', cls: 'name bb-col-name' },
    { label: '涨跌幅', cls: 'num bb-col-pct' },
    { label: '净买额', cls: 'num bb-col-money' },
    { label: '买入额', cls: 'num bb-col-money' },
    { label: '卖出额', cls: 'num bb-col-money' },
    { label: '上榜原因 / 资金解读', cls: 'name bb-col-reason' },
    { label: '买入席位（前 3）', cls: 'name bb-col-seats' },
    { label: '', cls: 'bb-col-toggle' },
  ];

  let payload = null;
  let activeTab = 'pool';
  let loading = false;

  // ---------------------------------------------------------------- 小工具
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
    }[c]));
  const dash = (v) => (v === null || v === undefined || v === '' ? '—' : v);
  const cls = (v) => (v == null ? '' : v > 0 ? 'up' : v < 0 ? 'down' : 'flat');
  const fmtTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('zh-CN', { hour12: false });
  };
  /** 腾讯行情时间 "YYYY-MM-DD HH:MM:SS" → HH:MM，跨天则带日期。 */
  const fmtQuoteTime = (raw) => {
    if (typeof raw !== 'string') return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(raw);
    if (!m) return '—';
    const y = m[1], mo = m[2], d = m[3], h = m[4], mi = m[5];
    const now = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
    return `${y}-${mo}-${d}` === today ? `${h}:${mi}` : `${Number(mo)}-${Number(d)} ${h}:${mi}`;
  };
  /** 龙虎榜日期是 yyyyMMdd，用它判断是不是今天，好标注 T+1。 */
  const todayYmd = () => {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  };
  const fmtPct = (v) => (v == null ? '—' : `${Number(v).toFixed(2)}%`);
  const fmtInt = (v) => (v == null ? '—' : String(Math.round(Number(v))));
  /** 元 → 万 / 亿。 */
  const fmtMoney = (v) => {
    if (v == null) return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
    if (a >= 1e4) return `${(n / 1e4).toFixed(2)}万`;
    return n.toFixed(0);
  };
  /** firstLimitTime（东财 fbt，HHMMSS / HHMM 数字）→ HH:MM。 */
  const fmtHM = (v) => {
    if (v == null) return '—';
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const s = String(Math.round(n));
    const norm = s.length <= 4 ? s.padStart(4, '0') : s.padStart(6, '0');
    return `${norm.slice(0, 2)}:${norm.slice(2, 4)}`;
  };

  function table(head, rowsHtml, emptyText, cls) {
    if (!rowsHtml) {
      return `<div class="empty">${esc(emptyText || '暂无数据')}</div>`;
    }
    const headHtml = head.map((h) => `<th class="${h.cls}">${esc(h.label)}</th>`).join('');
    return `<table${cls ? ` class="${esc(cls)}"` : ''}><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml}</tbody></table>`;
  }

  // ---------------------------------------------------------------- 热点池
  function poolMeta(p) {
    const pool = p.pool || {};
    const c = pool.counts || {};
    const b = pool.breadth || {};
    const parts = [
      `数据日期 <b>${esc(dash(p.poolDate))}</b>`,
      `涨停 <b>${esc(dash(c.limitUp))}</b> · 炸板 ${esc(dash(c.broken))} · 跌停 ${esc(dash(c.limitDown))}`,
      `上涨 ${esc(dash(b.up))} · 下跌 ${esc(dash(b.down))} · 平 ${esc(dash(b.flat))}`,
      `合并 ${esc(dash(c.merged))} 只 · 最高 ${esc(dash(p.ladder ? p.ladder.maxBoard : null))} 板`,
    ];
    if (pool.qdate && p.poolDate && pool.qdate !== p.poolDate) {
      parts.push(`<span class="warn">数据截至 ${esc(pool.qdate)}</span>`);
    }
    // 涨幅已用腾讯实时行情覆盖，这里标出报价时间，别把它和榜单日期混为一谈。
    const quote = pool.quote || {};
    if (!quote.skipped) {
      parts.push(`行情 ${esc(dash(fmtQuoteTime(quote.quoteAt)))}`);
      if (quote.missing && quote.missing.length) {
        parts.push(`<span class="warn">${quote.missing.length} 只无实时行情</span>`);
      }
    }
    if (p.stale) parts.push('<span class="warn">陈旧数据</span>');
    if (p.degraded) parts.push(`<span class="warn">降级：${esc(Object.keys(p.errors || {}).join('、') || '未知')}</span>`);
    parts.push(`更新 ${esc(fmtTime(p.at))}`);
    return parts.join('<span class="dot">·</span>');
  }

  function stockRow(s, i, meta) {
    const m = (meta && meta[s.code]) || {};
    const concepts = (m.concepts || []).slice(0, 3).join('/');
    const tags = (m.tags || []).join(' ');
    return `<tr>
      <td class="num">${i + 1}</td>
      <td class="name"><span class="nm">${esc(m.name || s.name || '—')}</span><span class="cd">${esc(s.code)}</span></td>
      <td class="num">${esc(dash(s.lianban))}</td>
      <td class="num ${cls(s.changePct)}">${fmtPct(s.changePct)}</td>
      <td class="num">${fmtHM(s.firstLimitTime)}</td>
      <td class="num">${fmtMoney(s.fund)}</td>
      <td class="num">${fmtMoney(s.limitUpAmount)}</td>
      <td class="name">${esc(dash(s.industry))}</td>
      <td class="name">${esc(concepts || '—')}</td>
      <td class="name tag">${esc(tags)}</td>
    </tr>`;
  }

  function renderPool(p) {
    metaEl.innerHTML = poolMeta(p);
    const stocks = (p.pool && Array.isArray(p.pool.stocks) ? p.pool.stocks : []).slice();
    if (!p.pool) {
      bodyEl.innerHTML = table(POOL_HEAD, null, '暂无热点池数据，点「刷新」重试');
      return;
    }
    if (!stocks.length) {
      bodyEl.innerHTML = table(POOL_HEAD, null, '热点池为空（可能非交易时段或上游未发布）');
      return;
    }
    const rows = stocks.map((s, i) => stockRow(s, i, p.meta)).join('');
    bodyEl.innerHTML = table(POOL_HEAD, rows);
  }

  // ---------------------------------------------------------------- 连板梯队
  function renderLadder(p) {
    const ladder = p.ladder;
    if (!ladder) {
      metaEl.innerHTML = '暂无连板梯队';
      bodyEl.innerHTML = table(POOL_HEAD, null, '暂无连板梯队数据');
      return;
    }
    metaEl.innerHTML = [
      `梯队日期 <b>${esc(dash(ladder.date))}</b>`,
      `最高 <b>${esc(dash(ladder.maxBoard))}</b> 板`,
      `共 ${esc(dash(ladder.total))} 只`,
    ].join('<span class="dot">·</span>');

    const tiers = Array.isArray(ladder.tiers) ? ladder.tiers : [];
    if (!tiers.length) {
      bodyEl.innerHTML = table(POOL_HEAD, null, '今日无连板股');
      return;
    }
    bodyEl.innerHTML = tiers
      .map((t) => {
        const rows = (t.stocks || []).map((s, i) => stockRow(s, i, p.meta)).join('');
        return `<div class="ladder-tier">
          <div class="ladder-tier-head">${esc(dash(t.lianban))} 连板 <span>${esc(dash(t.count))} 只</span></div>
          ${table(POOL_HEAD, rows)}
        </div>`;
      })
      .join('');
  }

  // ---------------------------------------------------------------- 龙虎榜
  /** 营业部全称太长，截短显示；完整名称放 title / 明细里。 */
  const shortDept = (dept) =>
    String(dept == null ? '' : dept)
      .replace(/证券股份有限公司/g, '')
      .replace(/股份有限公司/g, '')
      .replace(/证券营业部$/, '')
      .slice(0, 14);

  /** 一个席位的小 chip：名字 + 净买额，净额为正红负绿。 */
  function seatChip(seat) {
    if (!seat) return '';
    const name = String(seat.dept || '—');
    const title = `${name}｜买 ${fmtMoney(seat.buy)}｜卖 ${fmtMoney(seat.sell)}｜净 ${fmtMoney(seat.net)}`
      + `${seat.win3d == null ? '' : `｜3日胜率 ${fmtPct(seat.win3d)}`}`;
    return `<span class="bb-seat-chip" title="${esc(title)}">`
      + `<span class="bb-seat-name">${esc(shortDept(name))}</span>`
      + `<b class="${cls(seat.net)}">${fmtMoney(seat.net)}</b></span>`;
  }

  /** 从真实席位算出「谁在买」，不编故事：机构几席、陆股通、领买、领卖。 */
  function seatBrief(row) {
    const buy = Array.isArray(row.buySeats) ? row.buySeats : [];
    const sell = Array.isArray(row.sellSeats) ? row.sellSeats : [];
    if (!buy.length && !sell.length) return null;
    const sumNet = (list) => list.reduce((a, s) => a + (Number(s.net) || 0), 0);
    const inst = buy.filter((s) => /机构专用/.test(String(s.dept || '')));
    const connect = buy.filter((s) => /沪股通|深股通/.test(String(s.dept || '')));
    const parts = [];
    const isInstOrConnect = (s) => /机构专用|沪股通|深股通/.test(String(s.dept || ''));
    if (inst.length) parts.push(`机构 ${inst.length} 席 净买 ${fmtMoney(sumNet(inst))}`);
    if (connect.length) parts.push(`陆股通 净买 ${fmtMoney(sumNet(connect))}`);
    // 领买优先挑非机构/陆股通的营业部，免得和上面的概括重复。
    const leadBuy = buy.find((s) => !isInstOrConnect(s)) || buy[0];
    if (leadBuy && !parts.some((p) => p.includes(shortDept(leadBuy.dept)))) {
      parts.push(`领买 ${shortDept(leadBuy.dept)} ${fmtMoney(leadBuy.net)}`);
    }
    if (sell[0]) parts.push(`领卖 ${shortDept(sell[0].dept)} ${fmtMoney(sell[0].net)}`);
    return parts.join('；');
  }

  function seatDetailTable(list) {
    if (!Array.isArray(list) || !list.length) return '<div class="bb-none">—（未取到席位明细）</div>';
    return `<table class="bb-seat-table"><thead><tr>
      <th>席位 / 营业部</th><th>买入</th><th>卖出</th><th>净额</th><th>3日胜率</th>
    </tr></thead><tbody>${list
      .map(
        (s) => `<tr>
        <td class="name" title="${esc(String(s.dept || ''))}">${esc(String(s.dept || '—'))}</td>
        <td class="num">${fmtMoney(s.buy)}</td>
        <td class="num">${fmtMoney(s.sell)}</td>
        <td class="num ${cls(s.net)}">${fmtMoney(s.net)}</td>
        <td class="num">${fmtPct(s.win3d)}</td>
      </tr>`,
      )
      .join('')}</tbody></table>`;
  }

  function renderBillboard(p) {
    const bb = p.billboard || null;
    if (!bb) {
      metaEl.innerHTML = '暂无龙虎榜';
      bodyEl.innerHTML = table(BILLBOARD_HEAD, null, '暂无龙虎榜数据，点「刷新」重试');
      return;
    }
    // ⚠️ 龙虎榜收盘后才发布，盘中拿到的必然是上一交易日；显式标注，免得被当成今天的数据。
    const parts = [`龙虎榜日期 <b>${esc(dash(bb.billboardDate))}</b>`];
    const boardDay = String(bb.billboardDate || '').replace(/-/g, '');
    if (boardDay && boardDay !== todayYmd()) parts.push('上一交易日 · 收盘后发布');
    parts.push(`共 ${esc(dash(bb.count != null ? bb.count : (bb.rows || []).length))} 条`);
    if (bb.fromCache) parts.push('缓存');
    if (bb.stale) parts.push('<span class="warn">陈旧数据</span>');
    if (!bb.ok) {
      parts.push(`<span class="warn">${esc(bb.reason === 'no-data' ? '暂无数据' : '取数失败')}</span>`);
    }
    const ss = bb.seatStatus || null;
    if (ss && ss.ok && ss.stale) parts.push('<span class="warn">席位缓存（刷新失败）</span>');
    else if (ss && ss.ok && ss.fromCache) parts.push('席位缓存');
    else if (ss && ss.ok) parts.push('席位明细已加载');
    else parts.push('<span class="warn">席位明细未取到</span>');
    parts.push('点 ▸ 看买卖前 5');
    metaEl.innerHTML = parts.join('<span class="dot">·</span>');

    const rows = Array.isArray(bb.rows) ? bb.rows : [];
    if (!rows.length) {
      bodyEl.innerHTML = table(BILLBOARD_HEAD, null, bb.ok ? '今日暂无龙虎榜记录' : '取数失败，未拿到数据');
      return;
    }
    const html = rows
      .map((r, i) => {
        const buy = Array.isArray(r.buySeats) ? r.buySeats : [];
        const sell = Array.isArray(r.sellSeats) ? r.sellSeats : [];
        const brief = seatBrief(r);
        const briefHtml = brief
          ? esc(brief)
          : esc(ss && ss.ok ? '该股无席位明细' : '席位明细未取到');
        return `<tr class="bb-row">
          <td class="name bb-col-code">${esc(dash(r.code))}</td>
          <td class="name bb-col-name"><span class="nm">${esc(dash(r.name))}</span></td>
          <td class="num bb-col-pct ${cls(r.changePct)}">${fmtPct(r.changePct)}</td>
          <td class="num bb-col-money ${cls(r.netBuy)}">${fmtMoney(r.netBuy)}</td>
          <td class="num bb-col-money">${fmtMoney(r.buyAmt)}</td>
          <td class="num bb-col-money">${fmtMoney(r.sellAmt)}</td>
          <td class="name bb-col-reason">
            <div class="bb-reason-main">${esc(dash(r.explanation))}</div>
            <div class="bb-reason-brief">${briefHtml}</div>
            <div class="bb-reason-sub">${esc(dash(r.explain))}</div>
          </td>
          <td class="name bb-col-seats"><div class="bb-seat-list">${
            buy.slice(0, 3).map(seatChip).join('') || '<span class="bb-none">—</span>'
          }</div></td>
          <td class="bb-col-toggle">
            <button type="button" class="bb-toggle" data-idx="${i}" aria-expanded="false" title="展开买卖席位明细">▸</button>
          </td>
        </tr>
        <tr class="bb-detail-row" data-idx="${i}" hidden>
          <td colspan="${BILLBOARD_HEAD.length}">
            <div class="bb-detail">
              <div class="bb-detail-side">
                <div class="bb-detail-head">买入席位（前 5）</div>
                ${seatDetailTable(buy)}
              </div>
              <div class="bb-detail-side">
                <div class="bb-detail-head">卖出席位（前 5）</div>
                ${seatDetailTable(sell)}
              </div>
            </div>
          </td>
        </tr>`;
      })
      .join('');
    bodyEl.innerHTML = table(BILLBOARD_HEAD, html, null, 'bb-table');
  }

  // ---------------------------------------------------------------- 情绪
  function renderSentiment(p) {
    const st = p.sentiment || null;
    if (!st || !st.report) {
      metaEl.innerHTML = '暂无情绪数据';
      bodyEl.innerHTML = table([], null, st && st.errors ? Object.values(st.errors).join('；') : '暂无情绪数据，点「刷新」重试');
      return;
    }
    const r = st.report;
    const parts = [`数据日期 <b>${esc(dash(r.dataDate))}</b>`, `阶段 ${esc(dash(r.phase))}`];
    if (r.marketStale) parts.push(`<span class="warn">数据截至 ${esc(dash(r.dataDate))}</span>`);
    if (st.fromCache) parts.push('缓存');
    if (st.stale) parts.push('<span class="warn">陈旧数据</span>');
    parts.push(`更新 ${esc(fmtTime(st.at || r.at))}`);
    if (Array.isArray(r.missing) && r.missing.length) {
      const names = r.missing.map((k) => DIM_LABELS[k] || k).join('、');
      parts.push(`<span class="warn">缺：${esc(names)}</span>`);
    }
    metaEl.innerHTML = parts.join('<span class="dot">·</span>');

    const scoreHtml =
      r.score === null || r.score === undefined
        ? '<div class="senti-score">—</div><div class="senti-tier">暂无分数（维度缺失）</div>'
        : `<div class="senti-score">${r.score}</div>
           <div class="senti-tier" style="color:${esc(r.tier ? r.tier.fg : '')}">${esc(
             r.tier ? `${r.tier.icon} ${r.tier.label}` : '',
           )}</div>
           <div class="senti-desc">${esc(r.tier ? r.tier.desc : '')}</div>`;

    const partRows = (r.parts || [])
      .map((pt) => {
        const raw = pt.key === 'breadth' || pt.key === 'sealRate' ? fmtPct(pt.raw * 100) : fmtInt(pt.raw);
        return `<tr>
          <td class="name">${esc(pt.label)}</td>
          <td class="num">${esc(raw)}</td>
          <td class="num">${esc(dash(pt.mapped))}</td>
          <td class="num">${fmtPct((pt.effectiveWeight || 0) * 100)}</td>
        </tr>`;
      })
      .join('');

    bodyEl.innerHTML = `<div class="senti-top">${scoreHtml}</div>${table(
      [
        { label: '维度', cls: 'name' },
        { label: '原始值', cls: 'num' },
        { label: '映射分', cls: 'num' },
        { label: '有效权重', cls: 'num' },
      ],
      partRows,
      '没有可用维度',
    )}`;
  }

  // ---------------------------------------------------------------- 总渲染
  function render() {
    const p = payload;
    tabsEl.innerHTML = TABS.map(
      (t) => `<button type="button" class="hotpool-tab${t.key === activeTab ? ' active' : ''}" data-tab="${t.key}">${esc(
        t.label,
      )}</button>`,
    ).join('');

    if (!p) {
      metaEl.innerHTML = '加载中…';
      bodyEl.innerHTML = '';
      return;
    }

    if (activeTab === 'ladder') renderLadder(p);
    else if (activeTab === 'billboard') renderBillboard(p);
    else if (activeTab === 'sentiment') renderSentiment(p);
    else renderPool(p);
  }

  function setState(text) {
    stateEl.textContent = text || '';
  }

  async function load(force) {
    if (loading) return;
    loading = true;
    setState(force ? '刷新中…' : '加载中…');
    try {
      const res = await window.nrDesktop.hotpoolList({ kind: 'hotpool', force: !!force });
      if (res && res.ok && res.payload) {
        payload = res.payload;
        setState('');
      } else {
        setState('取数失败');
      }
    } catch (err) {
      setState(`取数失败：${err && err.message ? err.message : err}`);
    } finally {
      loading = false;
      render();
    }
  }

  function switchTab(tab) {
    if (!TABS.some((t) => t.key === tab)) return;
    activeTab = tab;
    render();
  }

  // ---------------------------------------------------------------- 事件
  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.hotpool-tab');
    if (btn) switchTab(btn.dataset.tab);
  });
  // 龙虎榜：点 ▸ 展开 / 收起该股的买卖前 5 席位（只操作当前渲染出的明细行）。
  bodyEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.bb-toggle');
    if (!btn) return;
    const idx = btn.dataset.idx;
    const detail = bodyEl.querySelector(`.bb-detail-row[data-idx="${idx}"]`);
    if (!detail) return;
    const open = detail.hidden;
    detail.hidden = !open;
    btn.textContent = open ? '▾' : '▸';
    btn.setAttribute('aria-expanded', String(open));
  });
  refreshBtn.addEventListener('click', () => load(true));

  window.nrDesktop.onHotpool((snap) => {
    payload = snap;
    render();
  });
  window.nrDesktop.onHotpoolSwitch((e) => {
    switchTab(e && e.tab);
  });

  load(false);
})();
