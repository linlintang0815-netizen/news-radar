'use strict';

/**
 * AI 汇总上下文组装层。
 *
 * 职责只有一个：把主进程里已经抓好的四份快照 + 自选行情，压缩成一份
 * 「token 可控、字段可追溯、缺失为 null」的上下文，交给 ai.js 发给模型。
 *
 * 硬约束（沿用 docs/roadmap.md）：
 *   · 不做任何新抓取、不连自建服务器 —— 只读调用方传入的快照；
 *   · 缺失一律 null，不写 0 兜底，不编造股票代码；
 *   · 用 Node 内置 crypto 算指纹，不引入 npm 依赖。
 *
 * 降采样是确定性的：同一份快照每次得到完全相同的上下文，缓存指纹才能命中。
 */

const crypto = require('crypto');

const FEED_LIMIT = 30;
const SECTOR_GAINERS = 10;
const SECTOR_LOSERS = 5;
const THEME_LIMIT = 10;
const THEME_STOCKS = 5;
const LADDER_TIERS = 6;
const POOL_STOCKS = 12;
const BILLBOARD_LIMIT = 10;
const BILLBOARD_SEATS = 3;
const CONCEPT_AMOUNTS_LIMIT = 16;

function num(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function text(value, max) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return max && s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 按数值降序，null 一律沉底（绝不把 null 当 0 参与排序）。 */
function byDesc(field) {
  return (a, b) => (b[field] ?? -Infinity) - (a[field] ?? -Infinity);
}

function asTime(value) {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function pickFeed(feedPayload) {
  const items = Array.isArray(feedPayload && feedPayload.items) ? feedPayload.items : [];
  const ranked = items
    .slice()
    .sort((a, b) => {
      const imp = Number(!!b.important) - Number(!!a.important);
      if (imp) return imp;
      return Number(b.ts || 0) - Number(a.ts || 0);
    })
    .slice(0, FEED_LIMIT);
  return ranked.map((it) => ({
    time: asTime(it.time) || (it.ts ? asTime(new Date(it.ts).toISOString()) : null),
    source: text(it.sourceName || it.source, 24),
    title: text(it.title, 120),
    content: text(it.content, 180),
    important: Boolean(it.important),
  }));
}

function pickSectors(sectorPayload) {
  const tabs = Array.isArray(sectorPayload && sectorPayload.tabs) ? sectorPayload.tabs : [];
  const rows = [];
  for (const tab of tabs) {
    const key = tab && tab.key;
    if (key !== 'industry' && key !== 'concept') continue;
    for (const r of Array.isArray(tab.rows) ? tab.rows : []) {
      if (!r || !r.name) continue;
      rows.push({
        kind: key,
        name: text(r.name, 32),
        changePct: num(r.changePct),
        mainNetInflow: num(r.mainNetInflow),
        leadingName: text(r.leadingName, 24),
        leadingCode: text(r.leadingCode, 12),
        leadingChangePct: num(r.leadingChangePct),
        amount: num(r.amount),
      });
    }
  }
  const sorted = rows.slice().sort(byDesc('changePct'));
  const gainers = sorted.slice(0, SECTOR_GAINERS);
  const losers = sorted.slice(-SECTOR_LOSERS).reverse();
  const seen = new Set();
  const out = [];
  for (const r of [...gainers, ...losers]) {
    if (seen.has(r.name)) continue;
    seen.add(r.name);
    out.push(r);
  }
  return out;
}

function pickThemes(themePayload) {
  const rows = Array.isArray(themePayload && themePayload.rows) ? themePayload.rows : [];
  return rows
    .slice()
    .sort(byDesc('boardPct'))
    .slice(0, THEME_LIMIT)
    .map((r) => ({
      name: text(r.name, 32),
      boardName: text(r.boardName, 32),
      boardPct: num(r.boardPct),
      avgPct: num(r.avgPct),
      stockCount: num(r.stockCount),
      top: (Array.isArray(r.top) ? r.top : [])
        .slice(0, THEME_STOCKS)
        .map((s) => ({
          code: text(s.code, 12),
          name: text(s.name, 24),
          changePct: num(s.changePct),
          amount: num(s.amount),
        })),
    }));
}

function pickHotpool(hotPayload) {
  const pool = hotPayload && hotPayload.pool;
  const ladder = hotPayload && hotPayload.ladder;
  const tiers = Array.isArray(ladder && ladder.tiers) ? ladder.tiers : [];
  const stocks = Array.isArray(pool && pool.stocks) ? pool.stocks : [];
  return {
    poolDate: text(pool && pool.poolDate, 16),
    counts: pool && pool.counts ? { ...pool.counts } : null,
    breadth: pool && pool.breadth ? { ...pool.breadth } : null,
    ladder: tiers.slice(0, LADDER_TIERS).map((t) => ({
      lianban: num(t.lianban),
      count: num(t.count),
      stocks: (Array.isArray(t.stocks) ? t.stocks : [])
        .slice(0, 3)
        .map((s) => ({ code: text(s.code, 12), name: text(s.name, 24) })),
    })),
    stocks: stocks
      .slice()
      .sort((a, b) => (num(b.lianban) ?? -1) - (num(a.lianban) ?? -1) || byDesc('changePct')(a, b))
      .slice(0, POOL_STOCKS)
      .map((s) => ({
        code: text(s.code, 12),
        name: text(s.name, 24),
        lianban: num(s.lianban),
        changePct: num(s.changePct),
        limitUpAmount: num(s.limitUpAmount),
        industry: text(s.industry, 24),
        concepts: (Array.isArray(s.concepts) ? s.concepts : []).slice(0, 3).map((c) => text(c, 24)).filter(Boolean),
      })),
  };
}

function pickBillboard(hotPayload) {
  const rows = Array.isArray(hotPayload && hotPayload.billboard && hotPayload.billboard.rows)
    ? hotPayload.billboard.rows
    : [];
  return {
    billboardDate: text(hotPayload && hotPayload.billboard && hotPayload.billboard.billboardDate, 16),
    rows: rows
      .slice()
      .sort(byDesc('netBuy'))
      .slice(0, BILLBOARD_LIMIT)
      .map((r) => ({
        code: text(r.code, 12),
        name: text(r.name, 24),
        changePct: num(r.changePct),
        netBuy: num(r.netBuy),
        buyAmt: num(r.buyAmt),
        sellAmt: num(r.sellAmt),
        explanation: text(r.explanation, 80),
        seats: (Array.isArray(r.buySeats) ? r.buySeats : [])
          .slice(0, BILLBOARD_SEATS)
          .map((s) => ({ dept: text(s.dept, 48), buy: num(s.buy), net: num(s.net) })),
      })),
  };
}

/**
 * 上下文里提到的概念名 → 板块行的成交额 / 主力净流入。
 * 题材 boardName 与热点池 concepts 只有名字没有量能；用板块全量行按名回填，
 * 让模型判断「量能配合」时有据可依。只回被提到的名字，数量可控。
 */
function pickConceptAmounts(sectorPayload, themes, hotpool) {
  const wanted = new Set();
  for (const t of themes) {
    if (t.boardName) wanted.add(t.boardName);
    if (t.name) wanted.add(t.name);
  }
  for (const s of hotpool.stocks) {
    for (const c of s.concepts || []) wanted.add(c);
  }
  if (!wanted.size) return [];

  const tabs = Array.isArray(sectorPayload && sectorPayload.tabs) ? sectorPayload.tabs : [];
  const out = [];
  const seen = new Set();
  for (const tab of tabs) {
    if (!tab || tab.key !== 'concept') continue;
    for (const r of Array.isArray(tab.rows) ? tab.rows : []) {
      const name = text(r && r.name, 32);
      if (!name || !wanted.has(name) || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        changePct: num(r.changePct),
        mainNetInflow: num(r.mainNetInflow),
        amount: num(r.amount),
      });
      if (out.length >= CONCEPT_AMOUNTS_LIMIT) return out;
    }
  }
  return out;
}

function pickSentiment(hotPayload) {
  const wrapper = hotPayload && hotPayload.sentiment;
  if (!wrapper || typeof wrapper !== 'object' || wrapper.ok === false) return null;
  // 上游 sentiment 是 getSentiment() 的包装 {ok, report, ...}，真值在 .report 下。
  const st = wrapper.report && typeof wrapper.report === 'object' ? wrapper.report : wrapper;
  const tier = st.tier && typeof st.tier === 'object' ? st.tier.label || st.tier.name : st.tier;
  return {
    score: num(st.score),
    tier: text(tier, 24),
    phase: text(st.phase, 24),
    dataDate: text(st.dataDate, 16),
    marketStale: Boolean(st.marketStale),
    missing: Array.isArray(st.missing) ? st.missing.slice() : [],
    note: text(st.note, 80),
  };
}

function pickWatchlist(codes, quotesPayload) {
  const list = Array.isArray(codes) ? codes : [];
  const quotes = Array.isArray(quotesPayload && quotesPayload.quotes) ? quotesPayload.quotes : [];
  // config.codes 是带前缀的 key（sh600150），行情同时带 key 和裸 code（600150），
  // 必须按 key 建索引，否则每一只都查不到、全部输出 null。
  const normalize = (value) => {
    const s = text(value, 12);
    return s ? s.replace(/^(sh|sz|bj|hk|us|gb)/i, '').toLowerCase() : null;
  };
  const byCode = new Map();
  for (const q of quotes) {
    if (!q) continue;
    for (const key of [q.key, q.code]) {
      const n = normalize(key);
      if (n && !byCode.has(n)) byCode.set(n, q);
    }
  }
  const out = [];
  for (const code of list) {
    const q = byCode.get(normalize(code)) || null;
    if (!q) {
      out.push({ code: text(code, 12), name: null, price: null, changePct: null });
      continue;
    }
    out.push({
      code: text(q.key || q.code || code, 12),
      name: text(q.name, 24),
      price: num(q.price),
      changePct: num(q.changePct),
    });
  }
  return out;
}

/**
 * 组装上下文。deps 全部由主进程传入，本模块自己不 require 任何数据引擎。
 * @param {object} deps
 * @param {object} deps.feedPayload  feedEngine.payload(200)
 * @param {object} deps.sectorPayload sector.payload(200)
 * @param {object} deps.themePayload lastThemePayload
 * @param {object} deps.hotPayload  hotpool.payload()
 * @param {object} deps.quotesPayload lastPayload（含 quotes / dataAt）
 * @param {string[]} deps.codes config.codes
 */
function buildContext(deps = {}) {
  const feedPayload = deps.feedPayload || null;
  const sectorPayload = deps.sectorPayload || null;
  const themePayload = deps.themePayload || null;
  const hotPayload = deps.hotPayload || null;
  const quotesPayload = deps.quotesPayload || null;

  const feed = pickFeed(feedPayload);
  const sectors = pickSectors(sectorPayload);
  const themes = pickThemes(themePayload);
  const hotpool = pickHotpool(hotPayload);
  const billboard = pickBillboard(hotPayload);
  const sentiment = pickSentiment(hotPayload);
  const watchlist = pickWatchlist(deps.codes, quotesPayload);
  const conceptAmounts = pickConceptAmounts(sectorPayload, themes, hotpool);

  const notes = [];
  if (!feedPayload) notes.push('快讯快照不可用');
  if (!sectorPayload) notes.push('板块快照不可用');
  if (!themePayload || themePayload.ok === false) notes.push('题材快照不可用');
  if (!hotPayload || hotPayload.ok === false) notes.push('热点池快照不可用');

  const times = [
    feedPayload && feedPayload.at,
    sectorPayload && sectorPayload.at,
    themePayload && themePayload.at,
    hotPayload && hotPayload.at,
    quotesPayload && (quotesPayload.dataAt || quotesPayload.at),
  ]
    .map(asTime)
    .filter(Boolean)
    .sort();
  const asOf = times.length ? times[times.length - 1] : null;

  const stable = {
    asOf,
    notes,
    sources: {
      feed: { at: asTime(feedPayload && feedPayload.at), used: feed.length, total: feedPayload && feedPayload.status ? feedPayload.status.itemCount : null },
      sector: {
        at: asTime(sectorPayload && sectorPayload.at),
        stale: Boolean(sectorPayload && sectorPayload.marketStale),
        tokenOk: sectorPayload ? Boolean(sectorPayload.tokenOk) : null,
        used: sectors.length,
      },
      theme: { at: asTime(themePayload && themePayload.at), ok: themePayload ? themePayload.ok !== false : false, used: themes.length },
      hotpool: {
        at: asTime(hotPayload && hotPayload.at),
        poolDate: hotpool.poolDate,
        stale: Boolean(hotPayload && hotPayload.stale),
        used: hotpool.stocks.length,
      },
      billboard: { date: billboard.billboardDate, used: billboard.rows.length },
      sentiment: sentiment ? { dataDate: sentiment.dataDate, score: sentiment.score } : null,
      watchlist: { count: watchlist.length },
      conceptAmounts: { used: conceptAmounts.length },
    },
    feed,
    sectors,
    themes,
    conceptAmounts,
    hotpool,
    billboard,
    sentiment,
    watchlist,
  };

  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(stable))
    .digest('hex')
    .slice(0, 20);

  return {
    ...stable,
    generatedAt: new Date().toISOString(),
    fingerprint,
    // 粗估 token：中文按 1.5 字符/token，英文数字按 4 字符/token。只用于提示，不用于截断。
    estimatedTokens: Math.round(JSON.stringify(stable).length / 2),
  };
}

module.exports = { buildContext };
