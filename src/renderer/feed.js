'use strict';

/**
 * 快讯窗口渲染层。
 *
 * 数据全部来自主进程的 feed 引擎（window.nrDesktop.feedList / onFeed）。
 * 这里只做显示，不做任何抓取，也不做任何「兜底」：
 * 缺时间就显示「—」，缺内容就什么都不显示，绝不用 0 / 占位假数据填满界面。
 */

(function () {
  const listEl = document.getElementById('feedList');
  const sourcesEl = document.getElementById('feedSources');
  const stateEl = document.getElementById('feedState');
  const refreshBtn = document.getElementById('feedRefresh');

  let busy = false;

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  /** 缺失一律「—」。今天的时间只显示 HH:mm，跨天显示 MM-DD HH:mm。 */
  function fmtTime(item) {
    const t = item && item.time;
    if (!t) return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(t));
    if (!m) return String(t);
    const now = new Date();
    const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    return `${m[1]}-${m[2]}-${m[3]}` === today ? `${m[4]}:${m[5]}` : `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  }

  function renderSources(sources) {
    if (!Array.isArray(sources) || !sources.length) {
      sourcesEl.textContent = '';
      return;
    }
    sourcesEl.textContent = '';
    for (const s of sources) {
      const chip = document.createElement('span');
      const ok = s.ok === true;
      const skipped = s.skipped === true;
      chip.className = 'feed-src' + (ok ? ' ok' : skipped ? ' skipped' : ' bad');
      chip.textContent = s.name;
      const bits = [];
      if (ok) bits.push(`${s.count} 条`);
      else if (skipped) bits.push('已跳过');
      else bits.push(s.error || '取不到');
      if (ok && Number.isFinite(s.ms) && s.ms > 0) bits.push(`${s.ms}ms`);
      chip.title = `${s.name}：${bits.join('，')}`;
      sourcesEl.appendChild(chip);
    }
  }

  function renderItem(item) {
    const el = document.createElement('div');
    el.className = 'feed-item' + (item.important ? ' important' : '');

    const head = document.createElement('div');
    head.className = 'feed-head';

    const time = document.createElement('span');
    time.className = 'feed-time';
    time.textContent = fmtTime(item);
    head.appendChild(time);

    const source = document.createElement('span');
    source.className = 'feed-source';
    source.textContent = item.sourceName || '—';
    head.appendChild(source);

    if (item.important) {
      const star = document.createElement('span');
      star.className = 'feed-imp';
      star.textContent = '重要';
      head.appendChild(star);
    }

    if (Number(item.dupCount) > 1) {
      const dup = document.createElement('span');
      dup.className = 'feed-dup';
      dup.textContent = `×${item.dupCount}`;
      dup.title = Array.isArray(item.alsoOn) && item.alsoOn.length ? `也见于：${item.alsoOn.join('、')}` : '';
      head.appendChild(dup);
    }

    el.appendChild(head);

    const headline = item.title || item.content || '';
    if (headline) {
      const title = document.createElement('div');
      title.className = 'feed-title';
      title.textContent = headline;
      el.appendChild(title);
    }

    // 标题和正文同源同文时不再重复一遍。
    if (item.title && item.content && item.content !== item.title) {
      const body = document.createElement('div');
      body.className = 'feed-content';
      body.textContent = item.content;
      el.appendChild(body);
    }

    if (item.url) {
      const link = document.createElement('a');
      link.className = 'feed-link';
      link.href = item.url;
      link.textContent = '原文';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      el.appendChild(link);
    }

    return el;
  }

  function render(payload) {
    if (!payload || !Array.isArray(payload.items)) {
      listEl.textContent = '';
      listEl.appendChild(emptyBlock('暂无数据'));
      stateEl.textContent = '—';
      return;
    }
    renderSources(payload.sources);
    listEl.textContent = '';
    if (!payload.items.length) {
      listEl.appendChild(emptyBlock('还没有抓到快讯'));
    } else {
      const frag = document.createDocumentFragment();
      for (const item of payload.items) frag.appendChild(renderItem(item));
      listEl.appendChild(frag);
    }

    const st = payload.status || {};
    const bits = [`${payload.items.length} 条`];
    bits.push(`${st.okCount == null ? '—' : st.okCount}/${st.sourceCount == null ? '—' : st.sourceCount} 源正常`);
    if (st.pollCount) bits.push(`已轮询 ${st.pollCount} 次`);
    if (st.cache && st.cache.exists) {
      bits.push(st.cache.items ? `缓存 ${st.cache.items} 条` : '缓存空');
    } else {
      bits.push('无缓存');
    }
    stateEl.textContent = bits.join(' · ');
  }

  function emptyBlock(text) {
    const el = document.createElement('div');
    el.className = 'empty-block';
    el.textContent = text;
    return el;
  }

  async function load(force) {
    if (busy) return;
    busy = true;
    refreshBtn.disabled = true;
    try {
      const payload = await window.nrDesktop.feedList({ limit: 200, force: !!force });
      render(payload);
    } catch (err) {
      listEl.textContent = '';
      listEl.appendChild(emptyBlock(`读取失败：${(err && err.message) || err}`));
    } finally {
      busy = false;
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => load(true));

  if (window.nrDesktop && typeof window.nrDesktop.onFeed === 'function') {
    window.nrDesktop.onFeed((payload) => render(payload));
  }

  load(false);
})();
