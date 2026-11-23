'use strict';

/**
 * 端侧题材排行数据层探针 —— 在 node 里直接调模块，不启 Electron、不连服务器。
 *
 * 跑法：
 *   node scripts/probe-themes.cjs             # 池子 + 前 5 个题材的排行（约 20 秒）
 *   node scripts/probe-themes.cjs --full      # 38 个题材全量排行（约 60 秒，打 qt.gtimg.cn）
 *   node scripts/probe-themes.cjs --no-rank   # 只算池子与缓存，不拉行情
 *   node scripts/probe-themes.cjs --keep      # 跑完保留临时缓存目录
 *
 * 缓存目录：临时目录（os.tmpdir()/nr-probe-themes-<pid>），
 * 会把 %APPDATA%\news-radar-desktop\{sector-members,sector-boards}.json 复制进去，
 * 这样探针既能读到真数据，又不会往应用目录里写 theme-pools.json。
 *
 * 覆盖（对应任务 3）：
 *   A 静态清单：38 个题材、手工成分股行数 / 去重只数
 *   B 种子共现扩池：每题材池子大小、min/median/max、总去重只数、命中板块
 *   C 人工核对表：逐题材打印 keys + 选中板块（hit/size/purity/coverage/f1）
 *   D 排行（小样本）：名称 / stockCount / avgPct / topAvgPct / top3 / boards
 *   E 排序：pct 与 count 两种口径的顺序
 *   F 缓存命中：二次 ensurePool 不重算、二次排行不重新拉行情
 *   G 单源挂掉：monkeypatch globalThis.fetch —— 腾讯挂走新浪兜底；全挂不返回假数据
 *   H 交易时段：marketPhase / isQuoteTime / shouldFetchQuotes / marketStale
 *
 * 输出同时写到 _shots/probe-themes.json（已 gitignore）。
 * ⚠️ 全程不改仓库任何代码 —— 失败注入只替换 globalThis.fetch。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { THEMES, themeById, staticThemeCodes } = require(path.join(ROOT, 'src/main/theme-themes'));
const {
  computeBoardExtras, buildThemePools, toBoardMap, marketOf, normalizeCode,
} = require(path.join(ROOT, 'src/main/theme-expand'));
const themeCache = require(path.join(ROOT, 'src/main/theme-cache'));
const sectorCache = require(path.join(ROOT, 'src/main/sector-cache'));
const sectorNet = require(path.join(ROOT, 'src/main/sector-net'));
const { createThemeRanker, ymd, round4 } = require(path.join(ROOT, 'src/main/theme-rank'));
const { marketPhase, isQuoteTime, shouldFetchQuotes, shouldFetchPool } = require(path.join(ROOT, 'src/main/market-hours'));

const args = new Set(process.argv.slice(2));
const FULL = args.has('--full');
const NO_RANK = args.has('--no-rank');
const KEEP = args.has('--keep');

const APP_DIR = process.env.APPDATA ? path.join(process.env.APPDATA, 'news-radar-desktop') : null;
const DIR = path.join(os.tmpdir(), `nr-probe-themes-${process.pid}`);
fs.mkdirSync(DIR, { recursive: true });
const SHOTS = path.join(ROOT, '_shots');
fs.mkdirSync(SHOTS, { recursive: true });

const report = { at: new Date().toISOString(), full: FULL, scenarios: {} };

function section(n, title) {
  console.log(`\n${'='.repeat(72)}\n${n}. ${title}\n${'='.repeat(72)}`);
}

function line(label, value) {
  console.log(`  ${String(label).padEnd(22)} ${value}`);
}

function log(level, msg) {
  const tag = level === 'warn' ? 'WARN' : level === 'error' ? 'ERR ' : 'INFO';
  console.log(`  [${tag}] ${msg}`);
}
const logger = (level, msg) => log(level, msg);

/** 腾讯/新浪的 changePct 本身就是百分数（4.27 = +4.27%），这里只做格式化。 */
function pct(v) {
  if (v == null) return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function median(arr) {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** 把应用的板块缓存复制进探针临时目录（读真数据，但不往应用目录写东西）。 */
function copySectorInputs() {
  if (!APP_DIR || !fs.existsSync(APP_DIR)) {
    throw new Error(`找不到应用缓存目录：${APP_DIR || '(APPDATA 未设置)'}`);
  }
  const files = ['sector-members.json', 'sector-boards.json'];
  for (const f of files) {
    const from = path.join(APP_DIR, f);
    if (!fs.existsSync(from)) throw new Error(`缺少 ${from} —— 请先跑一次 sector:refresh 让板块缓存落盘`);
    fs.copyFileSync(from, path.join(DIR, f));
  }
  const info = sectorCache.createSectorCache({ dir: DIR, logger: () => {} }).cacheInfo();
  line('板块成分股', `${info.membersPath} (${info.membersBytes}B)`);
  line('板块字典', `${info.boardsPath} (${info.boardsBytes}B)`);
  return info;
}

function loadBoardInputs() {
  const sc = sectorCache.createSectorCache({ dir: DIR, logger: () => {} });
  const members = sc.readMembers({ ttlMs: 0 });
  const boards = sc.readBoards({ ttlMs: 0 });
  if (!members.ok || !boards.ok) throw new Error(`板块缓存读不出来：members=${members.code} boards=${boards.code}`);
  return { members, boards };
}

/** 场景 C：人工核对表。 */
function printAuditTable(built) {
  console.log('\n  每个题材的 keys 与命中板块（人工核对用：板块名与题材名/keys 应有明显语义重叠）');
  console.log(`  ${'题材'.padEnd(16)} ${'seeds'.padStart(5)} ${'池子'.padStart(5)}  命中板块（hit/size · purity · coverage · F1）`);
  let strong = 0;
  let weakOnly = 0;
  for (const t of THEMES) {
    const src = built.sources.get(t.id) || [];
    const pool = built.pools.get(t.id) || [];
    const best = src.reduce((m, b) => Math.max(m, b.coverage || 0), 0);
    if (best >= 0.5) strong += 1; else weakOnly += 1;
    const boards = src.length
      ? src.map((b) => `${b.boardName}(${b.hit}/${b.size} · p${b.purity} · c${b.coverage} · f${b.f1})`).join(' + ')
      : '（无合格板块，保持原清单）';
    console.log(`  ${t.id.padEnd(16)} ${String(t.stocks.length).padStart(5)} ${String(pool.length).padStart(5)}  ${boards}`);
    console.log(`  ${''.padEnd(16)} ${''.padStart(5)} ${''.padStart(5)}  keys: ${(t.keys || []).join(' / ')}`);
  }
  console.log(`\n  机器辅助判断：最大 coverage ≥ 0.5 的题材 ${strong}/${THEMES.length}，其余 ${weakOnly} 个偏弱（需人工重点核对）`);
  return { strong, weakOnly };
}

/** 场景 D：打印一个题材的排行行。 */
function printRow(row) {
  console.log(`  ${row.name} [${row.id}]  池子 ${row.stockCount} 只 · 已报价 ${row.pricedCount} 只`);
  line('avgPct（全池等权）', pct(row.avgPct));
  line('topAvgPct（前 20）', pct(row.topAvgPct));
  line('count', `${row.count}${row.count === row.stockCount ? '（= 池子只数，未注入快讯数）' : '（= 快讯命中数）'}`);
  line('expandSkipped', String(!!row.expandSkipped));
  line('boards', row.boards.map((b) => `${b.boardName}(${b.hit}/${b.size})`).join(' + ') || '—');
  const top3 = (row.top || []).slice(0, 3);
  console.log(`  top3: ${top3.length ? top3.map((s) => `${s.name} ${pct(s.changePct)}`).join(' | ') : '—（无行情）'}`);
}

// ---------------------------------------------------------------- 假行情

/** 造一条「今天」的新浪 A 股行情，涨幅由代码决定（确定性，便于断言）。 */
function fakeSinaPayload(label, today) {
  const code = String(label).replace(/^[a-z]+/, '');
  const seed = code.split('').reduce((n, ch) => n + ch.charCodeAt(0), 0);
  const prev = 10 + (seed % 17);
  const gain = ((seed % 400) - 100) / 100; // -1% .. +3%
  const price = Math.round(prev * (1 + gain / 100) * 100) / 100;
  const f = new Array(32).fill('');
  f[0] = `测试${code}`;
  f[1] = String(prev + 0.1);
  f[2] = String(prev);
  f[3] = String(price);
  f[4] = String(Math.round((price + 0.2) * 100) / 100);
  f[5] = String(Math.round((prev - 0.2) * 100) / 100);
  f[6] = String(price);
  f[7] = String(Math.round((price + 0.01) * 100) / 100);
  f[8] = '1000000';
  f[9] = '10500000';
  f[30] = today;
  f[31] = '15:00:00';
  return f.join(',');
}

function fakeResponse(text) {
  const buf = Buffer.from(text, 'utf8');
  return {
    ok: true,
    status: 200,
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

/** 一段「合法但不含任何请求标签」的腾讯响应：模拟腾讯抽风（HTTP 200 但内容不对）。 */
const FAKE_TENCENT_TEXT = `v_sh600000="${'~'.repeat(45)}";`;

/**
 * 包一层 globalThis.fetch：统计 + 按 host 注入失败 + 可选伪造腾讯/新浪。
 * 只替换 globalThis.fetch，不改仓库任何代码。
 */
function installFetchProbe({ counter, failHosts = [], fakeSina = false, fakeTencent = false, today }) {
  const failSet = new Set(failHosts.map((h) => String(h).toLowerCase()));
  globalThis.fetch = async function probedFetch(url, init) {
    const host = sectorNet.hostOf(String(url)).toLowerCase();
    counter.total += 1;
    counter.byHost[host] = (counter.byHost[host] || 0) + 1;
    if (failSet.has(host)) {
      const e = new Error(`探针注入失败：${host}`);
      e.code = 'PROBE_INJECTED';
      throw e;
    }
    if (fakeTencent && host.includes('gtimg.cn')) return fakeResponse(FAKE_TENCENT_TEXT);
    if (fakeSina && host.includes('sinajs.cn')) {
      // 新浪的 URL 是 https://hq.sinajs.cn/list=sh600519,sz000001（注意是 '=' 不是 '/'）
      const mark = '/list=';
      const labels = String(url).slice(String(url).indexOf(mark) + mark.length).split(',');
      return fakeResponse(labels.map((l) => `var hq_str_${l}="${fakeSinaPayload(l, today)}";`).join('\n'));
    }
    return realFetch(url, init);
  };
}

const realFetch = globalThis.fetch;

// ---------------------------------------------------------------- main

async function main() {
  const t0 = Date.now();
  section('A', '静态题材清单（照搬 core/themes.js 的 38 个）');
  const codes = staticThemeCodes();
  line('题材数', THEMES.length);
  line('手工成分股行数', THEMES.reduce((n, t) => n + t.stocks.length, 0));
  line('去重只数', new Set(codes).size);
  line('id 唯一', String(new Set(THEMES.map((t) => t.id)).size === THEMES.length));
  line('非法代码', String(codes.filter((c) => !normalizeCode(c)).length));
  const sizes = THEMES.map((t) => t.stocks.length);
  line('手工成分股 min/median/max', `${Math.min(...sizes)} / ${median(sizes)} / ${Math.max(...sizes)}`);
  report.scenarios.A = {
    themes: THEMES.length,
    seedRows: THEMES.reduce((n, t) => n + t.stocks.length, 0),
    seedCodes: new Set(codes).size,
  };

  section('B', '种子共现扩池（读 sector-members/sector-boards，纯计算不联网）');
  copySectorInputs();
  const { members, boards } = loadBoardInputs();
  const expanded = computeBoardExtras({ members: members.rows, boards: toBoardMap(boards.rows) });
  const built = buildThemePools({ themes: THEMES, extras: expanded.extras, sources: expanded.sources });
  const poolSizes = THEMES.map((t) => (built.pools.get(t.id) || []).length);
  line('命中板块数（去重）', expanded.stats.boards);
  line('有扩展板块的题材', `${expanded.stats.matched}/${expanded.stats.themes}`);
  line('总去重只数（跨题材）', built.stats.pool);
  line('池子大小 min/median/max', `${Math.min(...poolSizes)} / ${median(poolSizes)} / ${Math.max(...poolSizes)}`);
  line('兜底题材（无合格板块）', built.skipped.length ? JSON.stringify(built.skipped) : '无');
  line('对比线上实测', '线上 406→2,384 只 / median 68 / max 239；端侧手工清单 374 只 → 见上');
  report.scenarios.B = {
    stats: built.stats,
    poolSizes,
    min: Math.min(...poolSizes),
    median: median(poolSizes),
    max: Math.max(...poolSizes),
    skipped: built.skipped,
  };

  section('C', '人工核对表');
  const audit = printAuditTable(built);
  report.scenarios.C = audit;

  if (NO_RANK) {
    console.log('\n--no-rank：跳过行情排行。');
    return;
  }

  const sampleIds = FULL ? null : THEMES.slice(0, 5).map((t) => t.id);
  const ranker = createThemeRanker({ cacheDir: DIR, logger });

  section('D', `排行（${FULL ? '全量 38 个题材，约 60 秒' : '前 5 个题材小样本，约 20 秒'}）`);
  const counter = { total: 0, byHost: {} };
  installFetchProbe({ counter, today: ymd(Date.now()) });
  let r1;
  try {
    r1 = await ranker.getThemeRanking({ themeIds: sampleIds || undefined, sort: 'pct' });
  } finally {
    globalThis.fetch = realFetch;
  }
  line('ok', String(r1.ok));
  line('fromCache（池子）', String(r1.fromCache));
  line('phase / 现在', `${r1.phase}（isQuoteTime=${isQuoteTime()}）`);
  line('quoteDate / marketStale', `${r1.quoteDate || '—'} / ${r1.marketStale}（closed=${r1.closed}，snapshot=${r1.snapshot}）`);
  line('行情请求', `${counter.total} 次：${JSON.stringify(counter.byHost)}`);
  line('请求代码 / 拿到', `${r1.stats.requestedCodes} / ${r1.stats.pricedCodes}（missing ${r1.stats.missingCodes}）`);
  line('pool 来源', `${r1.at ? new Date(r1.at).toISOString() : '—'}（${r1.fromCache ? '缓存' : '本轮重算'}）`);
  for (const row of r1.rows) {
    console.log('');
    printRow(row);
  }
  report.scenarios.D = {
    ok: r1.ok,
    fromCache: r1.fromCache,
    marketStale: r1.marketStale,
    closed: r1.closed,
    snapshot: r1.snapshot,
    phase: r1.phase,
    quoteDate: r1.quoteDate,
    requests: counter,
    rows: r1.rows.map((r) => ({
      id: r.id, name: r.name, count: r.count, stockCount: r.stockCount, pricedCount: r.pricedCount,
      avgPct: r.avgPct, topAvgPct: r.topAvgPct, boards: r.boards, expandSkipped: r.expandSkipped,
      top3: (r.top || []).slice(0, 3).map((s) => ({ name: s.name, code: s.code, changePct: s.changePct })),
    })),
  };

  section('E', '排序口径（pct vs count，用注入的假行情，不联网）');
  const fakeQuotes = (entries) => ({
    ok: true,
    quotes: entries.map((e, i) => ({
      key: e.key, code: e.code, market: e.market, type: e.type, name: e.name,
      price: 10 + i, prevClose: 10, change: i, changePct: [3.5, -1.2, 0.8, 2.2, -0.5][i % 5],
      volume: 1, amount: 1, time: `${ymd(Date.now())} 15:00:00`, source: 'fake',
    })),
    missing: [], error: null, errors: [],
  });
  const rankerFake = createThemeRanker({ cacheDir: DIR, logger, quotesImpl: fakeQuotes });
  const sortIds = THEMES.slice(0, 8).map((t) => t.id);
  const byPct = await rankerFake.getThemeRanking({ themeIds: sortIds, sort: 'pct' });
  const byCount = await rankerFake.getThemeRanking({
    themeIds: sortIds, sort: 'count', newsCounts: { storage: 99, cooling: 3 },
  });
  console.log(`  pct  口径：${byPct.rows.map((r) => `${r.name}(${pct(r.avgPct)})`).join(' > ')}`);
  console.log(`  count 口径：${byCount.rows.map((r) => `${r.name}(${r.count})`).join(' > ')}`);
  const pctSorted = byPct.rows.every((r, i, a) => i === 0 || (a[i - 1].avgPct ?? -Infinity) >= (r.avgPct ?? -Infinity));
  const countSorted = byCount.rows.every((r, i, a) => i === 0 || a[i - 1].count >= r.count);
  line('pct 降序成立', String(pctSorted));
  line('count 降序成立', String(countSorted));
  const cntStorage = byCount.rows.find((r) => r.id === 'storage');
  const cntCooling = byCount.rows.find((r) => r.id === 'cooling');
  line('newsCounts 生效', `storage=${cntStorage.count}（池子 ${cntStorage.stockCount}）/ cooling=${cntCooling.count}（池子 ${cntCooling.stockCount}）`);
  report.scenarios.E = { pctSorted, countSorted, pctOrder: byPct.rows.map((r) => r.id), countOrder: byCount.rows.map((r) => r.id) };

  section('F', '缓存命中（二次不重算、不重拉板块成分股）');
  const c1 = { total: 0, byHost: {} };
  installFetchProbe({ counter: c1, today: ymd(Date.now()) });
  let r2;
  let p1;
  let p2;
  try {
    const t1 = Date.now();
    p1 = await ranker.ensurePool();
    const ms1 = Date.now() - t1;
    const t2 = Date.now();
    p2 = await ranker.ensurePool();
    const ms2 = Date.now() - t2;
    const netDuringEnsure = c1.total;
    r2 = await ranker.getThemeRanking({ themeIds: sampleIds || undefined, sort: 'pct' });
    line('ensurePool 第一次', `fromCache=${p1.fromCache}，用时 ${ms1}ms`);
    line('ensurePool 第二次', `fromCache=${p2.fromCache}（应 true），用时 ${ms2}ms，pool=${p2.stats.pool} 只`);
    line('两次 ensurePool 期间的网络请求', `${netDuringEnsure} 次（应 0：池子命中不碰网络）`);
    line('排行 fromCache', String(r2.fromCache));
    line('池缓存文件', `${themeCache.themePoolCacheInfo(ranker.poolFile).bytes}B`);
    const same = JSON.stringify(r1.rows.map((r) => [r.id, r.avgPct, r.topAvgPct])) === JSON.stringify(r2.rows.map((r) => [r.id, r.avgPct, r.topAvgPct]));
    line('两次排行数值一致', String(same));
    line('说明', '池子缓存命中 ⇒ 不重算、不重拉板块成分股；行情每次现拉（要新鲜，见 H 的节流）');
    report.scenarios.F = {
      firstFromCache: p1.fromCache, firstMs: ms1,
      secondFromCache: p2.fromCache, secondMs: ms2,
      poolCache: themeCache.themePoolCacheInfo(ranker.poolFile),
      ensureNetworkRequests: netDuringEnsure,
      rankFromCache: r2.fromCache, sameNumbers: same,
    };
  } finally {
    globalThis.fetch = realFetch;
  }

  section('G', '单源挂掉（monkeypatch globalThis.fetch）');

  // G1 腾讯抽风（HTTP 200 但内容里没有我们要的标签）→ 必须由新浪兜底把行情补齐。
  const g1 = { total: 0, byHost: {} };
  installFetchProbe({ counter: g1, fakeTencent: true, fakeSina: true, today: ymd(Date.now()) });
  let rG1;
  try {
    rG1 = await ranker.getThemeRanking({ themeIds: sampleIds || undefined, sort: 'pct' });
  } finally {
    globalThis.fetch = realFetch;
  }
  const topG1 = (rG1.rows || []).flatMap((r) => r.top || []);
  const allSina = topG1.length > 0 && topG1.every((s) => s.source === 'sina');
  line('腾讯抽风 → ok', `${rG1.ok}（应 true）`);
  line('请求分布', JSON.stringify(g1.byHost));
  line('拿到行情的 top 全部来自 sina', `${allSina}（共 ${topG1.length} 只）`);
  line('marketStale', `${rG1.marketStale}（假行情给的是今天 ${ymd(Date.now())}）`);
  printRow(rG1.rows[0]);
  report.scenarios.G1 = {
    ok: rG1.ok, byHost: g1.byHost, allSina, sinaQuotes: topG1.length, marketStale: rG1.marketStale,
    first: rG1.rows[0] && { id: rG1.rows[0].id, avgPct: rG1.rows[0].avgPct, source: rG1.rows[0].top && rG1.rows[0].top[0] && rG1.rows[0].top[0].source },
  };

  // G2 腾讯连不上（网络断）→ 不返回假数据，ok:false。
  const g2 = { total: 0, byHost: {} };
  installFetchProbe({ counter: g2, failHosts: ['qt.gtimg.cn', 'sqt.gtimg.cn', 'web.sqt.gtimg.cn', 'hq.sinajs.cn'] });
  let rG2;
  try {
    rG2 = await ranker.getThemeRanking({ themeIds: sampleIds || undefined, sort: 'pct' });
  } finally {
    globalThis.fetch = realFetch;
  }
  const rowsG2 = rG2.rows || [];
  const nullsOk = rowsG2.every((r) => r.avgPct === null && r.topAvgPct === null
    && Array.isArray(r.top) && r.top.length === 0
    && r.pricedCount === 0);
  const dumped = JSON.stringify(rowsG2);
  const noZero = !dumped.includes('"avgPct":0') && !dumped.includes('"topAvgPct":0') && !dumped.includes('"changePct":0');
  line('全挂 → ok', `${rG2.ok}（应 false） / code=${rG2.code}`);
  line('rows 仍返回题材数', `${rowsG2.length}（应等于样本数，面板不白屏）`);
  line('所有 avgPct/topAvgPct 为 null', String(nullsOk));
  line('没有假的 0 兜底', String(noZero));
  line('marketStale / snapshot', `${rG2.marketStale} / ${rG2.snapshot}`);
  line('错误信息', `${(rG2.errors || []).length} 条，首条：${(rG2.errors || [])[0] || '—'}`);
  report.scenarios.G2 = { ok: rG2.ok, code: rG2.code, rows: rowsG2.length, nullsOk, noZero, marketStale: rG2.marketStale, snapshot: rG2.snapshot, errors: rG2.errors };

  section('H', '交易时段与快照角标');
  line('marketPhase(now)', marketPhase());
  line('isQuoteTime(now)', String(isQuoteTime()));
  line('shouldFetchQuotes（新鲜）', String(shouldFetchQuotes(Date.now(), { marketStale: false, quoteAgeMs: 0 })));
  line('shouldFetchQuotes（ stale）', String(shouldFetchQuotes(Date.now(), { marketStale: true, quoteAgeMs: 0 })));
  line('shouldFetchPool（ stale）', String(shouldFetchPool(Date.now(), { poolAgeMs: 0, stale: true })));
  line('本地今天', ymd(Date.now()));
  line('角标规则', 'marketStale=true → 「非今日数据」；closed=true 且 marketStale=false → 「休市快照」；snapshot 为两者之或');
  report.scenarios.H = { phase: marketPhase(), isQuoteTime: isQuoteTime(), today: ymd(Date.now()) };

  // ---------------------------------------------------------------- 收尾
  const file = path.join(SHOTS, 'probe-themes.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`\n${'='.repeat(72)}`);
  console.log(`探针结束，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s。快照：${file}`);
  console.log(`临时目录 ${KEEP ? '保留' : '已清理'}：${DIR}`);
  if (!KEEP) fs.rmSync(DIR, { recursive: true, force: true });
}

main().catch((e) => {
  globalThis.fetch = realFetch;
  console.error('探针异常：', e);
  process.exitCode = 1;
});
