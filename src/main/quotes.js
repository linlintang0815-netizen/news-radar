'use strict';

/**
 * 行情聚合层：腾讯优先，腾讯不支持（期货 / 全球指数）或腾讯漏掉的代码走新浪，
 * 两个源都拿不到才报错。任何情况下都不伪造 0 / 空数据。
 */

const tencent = require('./quotes-tencent');
const sina = require('./quotes-sina');

async function fetchQuotes(entries, options = {}) {
  const list = (entries || []).filter((e) => e && e.key);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const byKey = new Map(list.map((e) => [e.key, e]));
  const quotes = new Map();
  const errors = [];

  const tencentEntries = list.filter((e) => tencent.isTencentSupported(e));
  const sinaOnlyEntries = list.filter((e) => !tencent.isTencentSupported(e));

  if (tencentEntries.length) {
    const t = await tencent.fetchTencent(tencentEntries, { timeoutMs });
    for (const q of t.quotes) quotes.set(q.key, q);
    if (t.error) errors.push(t.error);
    // 腾讯漏掉的（次新股、停牌、标签不匹配等）交给新浪补
    if (t.missing.length) {
      const retry = t.missing.map((k) => byKey.get(k)).filter(Boolean);
      if (retry.length) {
        const s = await sina.fetchSina(retry, { timeoutMs });
        for (const q of s.quotes) quotes.set(q.key, q);
        if (s.error) errors.push(s.error);
      }
    }
  }

  if (sinaOnlyEntries.length) {
    const s = await sina.fetchSina(sinaOnlyEntries, { timeoutMs });
    for (const q of s.quotes) quotes.set(q.key, q);
    if (s.error) errors.push(s.error);
  }

  const missing = list.filter((e) => !quotes.has(e.key)).map((e) => e.key);
  const ok = quotes.size > 0;
  return {
    ok,
    quotes: [...quotes.values()],
    missing,
    error: ok ? null : errors.join('；') || '行情暂时取不到，请稍后重试',
    errors,
  };
}

module.exports = { fetchQuotes };
