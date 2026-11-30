'use strict';

/**
 * 移动端题材排行缓存层。
 *
 * 首次直接拉全池行情要 2000+ 只票 / 约 30s，先返回随包快照顶住 UI，
 * 后台刷新成功后供后续访问使用；下拉刷新永远绕过缓存。
 * CommonJS 写法是为了能在 Node 探针里直接 require 验证。
 */

const TTL_MS = 5 * 60_000;

function localYmd(t) {
  const d = t instanceof Date ? t : new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 随包快照按生成当天判新鲜；隔天再打开要如实挂「行情非当日」。 */
function adapt(result) {
  if (!result || !result.ok) return result;
  const marketStale = !result.quoteDate || result.quoteDate !== localYmd(Date.now());
  return {
    ...result,
    marketStale,
    snapshot: marketStale || Boolean(result.closed),
    fromCache: true,
  };
}

function sortByCount(result) {
  if (!result || !Array.isArray(result.rows)) return result;
  const rows = result.rows.slice().sort((a, b) => (b.count - a.count)
    || ((b.avgPct ?? -Infinity) - (a.avgPct ?? -Infinity))
    || String(a.name).localeCompare(String(b.name)));
  return { ...result, rows, sort: 'count' };
}

/**
 * @param {object} real theme-rank.createThemeRanker() 的实例
 * @param {object} bundled 随包快照 theme-ranking.json
 */
function createCachedThemeRanker(real, bundled) {
  const cache = new Map([
    ['board', { at: 0, result: bundled, bundled: true }],
    ['count', { at: 0, result: sortByCount(bundled), bundled: true }],
  ]);
  const refreshing = new Map();

  function refresh(key, opts) {
    const running = refreshing.get(key);
    if (running) return running;
    const task = Promise.resolve()
      .then(() => real.getThemeRanking({ ...opts, force: true }))
      .then((r) => {
        if (r && r.ok) cache.set(key, { at: Date.now(), result: r, bundled: false });
        return r;
      })
      .finally(() => { refreshing.delete(key); });
    refreshing.set(key, task);
    return task;
  }

  return {
    async getThemeRanking(opts = {}) {
      const key = opts.sort === 'count' ? 'count' : 'board';
      const hit = cache.get(key);
      const fresh = hit && !hit.bundled && Date.now() - hit.at < TTL_MS;
      if (!opts.force && hit && (fresh || hit.bundled)) {
        if (hit.bundled) refresh(key, opts).catch(() => {});
        return adapt(hit.result);
      }
      return refresh(key, opts);
    },
    getThemePool(id, opts) {
      return real.getThemePool(id, opts);
    },
  };
}

module.exports = createCachedThemeRanker;
