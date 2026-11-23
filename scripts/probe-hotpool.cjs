'use strict';

/**
 * 端侧热点池数据层探针 —— 在 node 里直接调抓取函数，不启 Electron、不连服务器。
 *
 * 跑法：node scripts/probe-hotpool.cjs
 * 缓存目录：默认走环境变量 NR_CACHE_DIR（见 resolveCacheDir），没设就落临时目录。
 *
 * 覆盖：
 *  A 正常一轮：涨停/炸板/跌停/涨跌分布/热榜各自成功与条数、交叉验证、连板梯队分层
 *  B 龙虎榜：条数 + billboardDate（盘后才发布，必须显式标日期）
 *  C 情绪温度计：score / tier / parts / missing / marketStale
 *  D 缓存命中：二次读缓存 fromCache=true
 *  E 单源挂掉：monkeypatch globalThis.fetch 只让炸板池挂，其它源照常 + degraded
 *  F 三路全挂：push2ex 全挂时情绪必须 ok:false 且**不写缓存**（不把缺数据伪装成读数）
 *  G 单路失败走缺失归一：只让涨跌分布挂，分数照算但 missing 里有 up/down
 *  H 非交易时段：marketPhase / isQuoteTime / shouldFetchQuotes / shouldFetchPool
 *  I 同花顺 v token：长度 60、mask、轮换
 *
 * 输出同时写到 _shots/probe-hotpool.json（已 gitignore）。
 * ⚠️ 全程不改仓库任何代码 —— 失败注入只替换 globalThis.fetch。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { getPool, buildPool, buildLadder } = require('../src/main/hotpool-pool');
const { getBillboard, fetchBillboard } = require('../src/main/billboard');
const { getSentiment, buildSentimentReport } = require('../src/main/sentiment');
const { marketPhase, isQuoteTime, shouldFetchQuotes, shouldFetchPool } = require('../src/main/market-hours');
const { fetchThsHot, issueThsToken, resetThsTokenCache, thsTokenStatus, maskToken, THS_TOKEN_LEN } = require('../src/main/hotpool-ths');
const { fetchZtPool, fetchZbPool, fetchDtPool, fetchZdfenBu } = require('../src/main/hotpool-push2ex');
const { ymd, sameDay } = require('../src/main/hotpool-dates');

const realFetch = globalThis.fetch;
const shotsDir = path.join(__dirname, '..', '_shots');

function line(title) {
  console.log(`\n=== ${title} ===`);
}

function bool(v) {
  return v ? '通过' : '不符';
}

function partRow(name, p) {
  const state = p && p.ok ? 'OK' : 'FAIL';
  const n = p && p.tc !== null && p.tc !== undefined ? p.tc : p && p.count !== null && p.count !== undefined ? p.count : 'null';
  console.log(`  ${name.padEnd(12)} ${state.padEnd(6)} 条数=${String(n).padEnd(6)} 日期=${p && p.date ? p.date : 'null'} ${p && p.ok ? '' : `错误=${p && p.error ? p.error : JSON.stringify(p && p.errors)}`}`);
  return { name, ok: Boolean(p && p.ok), tc: p ? p.tc ?? null : null, count: p ? p.count ?? null : null, date: p ? p.date ?? null : null, reason: p ? p.reason ?? null : null, error: p ? p.error ?? null : null };
}

async function main() {
  const report = { at: new Date().toISOString(), scenarios: {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-hotpool-'));
  process.env.NR_CACHE_DIR = tmp;
  console.log(`缓存目录: ${tmp}`);

  const logger = (m) => console.log(`  [log] ${m}`);

  // ---------------------------------------------------------------- A
  line('场景 A：正常一轮（5 源 + 连板梯队 + 交叉验证）');
  const zt = await fetchZtPool(null, {});
  const zb = await fetchZbPool(null, {});
  const dt = await fetchDtPool(null, {});
  const fb = await fetchZdfenBu(null, {});
  const rows = [partRow('涨停池', zt), partRow('炸板池', zb), partRow('跌停池', dt), partRow('涨跌分布', fb)];
  console.log(`  交叉验证 fenbu['11'] == 涨停池 tc : ${fb.limitUp} == ${zt.tc} -> ${bool(fb.limitUp === zt.tc)}`);
  console.log(`  交叉验证 fenbu['-11'] == 跌停池 tc: ${fb.limitDown} == ${dt.tc} -> ${bool(fb.limitDown === dt.tc)}`);
  console.log(`  市场宽度: ${fb.up} 涨 / ${fb.down} 跌 / ${fb.flat} 平`);

  const bb = await getBillboard({ cacheDir: tmp, logger });
  console.log(`\n龙虎榜: ${bb.count} 条，billboardDate=${bb.billboardDate}（今天 ${new Date().toISOString().slice(0, 10)}）`);

  const rA = await getPool({ cacheDir: tmp, logger, billboard: { ok: bb.ok, date: bb.billboardDate, rows: bb.rows } });
  const pool = rA.pool;
  console.log(`\n池子: ${rA.ok ? 'OK' : 'FAIL'} fromCache=${rA.fromCache} degraded=${pool.degraded}`);
  console.log(`  poolDate=${pool.poolDate} limitUpDate=${pool.limitUpDate} qdate=${pool.qdate}`);
  console.log(`  counts=${JSON.stringify(pool.counts)}`);
  console.log(`  breadth=${JSON.stringify(pool.breadth)}`);
  console.log(`  checks=${JSON.stringify(pool.checks)}`);
  console.log(`  errors=${JSON.stringify(pool.errors)}`);
  console.log(`  merged=${pool.stocks.length} 只，来源分布=${JSON.stringify(pool.stocks.reduce((a, s) => ({ ...a, [s.sources.length]: (a[s.sources.length] || 0) + 1 }), {}))}`);
  const lad = buildLadder(pool);
  console.log(`\n连板梯队: 共 ${lad.tiers.length} 层，最高 ${lad.maxBoard} 板`);
  for (const t of lad.tiers) {
    console.log(`  ${String(t.lianban).padStart(2)} 板: ${String(t.count).padStart(3)} 只  首只=${t.stocks[0].name}(${t.stocks[0].code})`);
  }
  const cacheFile = path.join(tmp, '.newsradar-hotpool.json');
  console.log(`\n缓存落盘: ${fs.existsSync(cacheFile) ? '是' : '否'} ${fs.existsSync(cacheFile) ? fs.statSync(cacheFile).size + ' 字节' : ''}`);
  report.scenarios.normal = {
    rows,
    crossCheck: { limitUp: fb.limitUp === zt.tc, limitDown: fb.limitDown === dt.tc },
    breadth: { up: fb.up, down: fb.down, flat: fb.flat },
    billboard: { count: bb.count, billboardDate: bb.billboardDate },
    pool: {
      ok: rA.ok, fromCache: rA.fromCache, degraded: pool.degraded, poolDate: pool.poolDate,
      limitUpDate: pool.limitUpDate, qdate: pool.qdate, counts: pool.counts, breadth: pool.breadth,
      checks: pool.checks, errors: pool.errors, merged: pool.stocks.length,
    },
    ladder: { tiers: lad.tiers.map((t) => ({ lianban: t.lianban, count: t.count, first: t.stocks[0] ? t.stocks[0].name : null })), maxBoard: lad.maxBoard },
    cacheExists: fs.existsSync(cacheFile),
    cacheBytes: fs.existsSync(cacheFile) ? fs.statSync(cacheFile).size : 0,
  };

  // ---------------------------------------------------------------- D
  line('场景 D：缓存命中（二次读同一个目录）');
  const rD = await getPool({ cacheDir: tmp });
  console.log(`  二次读取 fromCache=${rD.fromCache}（TTL 60s 内应为 true）`);
  console.log(`  合并只数一致: ${rD.pool.stocks.length === pool.stocks.length ? '通过' : '不符'}`);
  report.scenarios.cacheHit = { fromCache: rD.fromCache, sameMerged: rD.pool.stocks.length === pool.stocks.length };

  // ---------------------------------------------------------------- B
  line('场景 B：龙虎榜条数与 billboardDate');
  const todayKey = ymd(new Date());
  console.log(`  billboardDate=${bb.billboardDate}  count=${bb.count}（今天=${todayKey}）`);
  // 收盘后晚些时候东财会发布当日龙虎榜；没发布时必须回落到上一交易日并显式标日期。
  // 无论哪种，billboardDate 都不能是空的，也不能是「未来」。
  console.log(`  日期非空且不晚于今天: ${bool(bb.billboardDate && bb.billboardDate <= todayKey)}`);
  console.log(`  日期就是今天吗: ${sameDay(bb.billboardDate, todayKey) ? '是（当日已发布）' : '否（当日未发布，已回落上一交易日）'}`);
  if (bb.rows[0]) {
    console.log(`  首行: ${bb.rows[0].name}(${bb.rows[0].code}) 净买=${(bb.rows[0].netBuy / 1e8).toFixed(2)}亿 原因=${bb.rows[0].explanation}`);
  }
  report.scenarios.billboard = { billboardDate: bb.billboardDate, count: bb.count, ok: bb.ok, reason: bb.reason, sample: bb.rows[0] || null };

  // ---------------------------------------------------------------- C
  line('场景 C：情绪温度计');
  const rC = await getSentiment({ cacheDir: tmp, pool, logger });
  const s = rC.report;
  console.log(`  ok=${rC.ok} score=${s.score} tier=${s.tier ? `${s.tier.icon}${s.tier.label}` : 'null'} degraded=${s.degraded}`);
  console.log(`  phase=${s.phase} dataDate=${s.dataDate} marketStale=${s.marketStale} note=${s.note || '(空)'}`);
  console.log(`  missing=${JSON.stringify(s.missing)}`);
  for (const p of s.parts) {
    console.log(`    ${p.label.padEnd(6)} raw=${String(p.raw).padEnd(8)} mapped=${String(p.mapped).padEnd(6)} 权重=${p.weight} 有效权重=${p.effectiveWeight}`);
  }
  console.log(`  权重和校验: parts 有效权重合计=${s.parts.reduce((a, p) => a + p.effectiveWeight, 0).toFixed(4)}`);
  report.scenarios.sentiment = {
    ok: rC.ok, score: s.score, tier: s.tier ? s.tier.label : null, degraded: s.degraded,
    phase: s.phase, dataDate: s.dataDate, marketStale: s.marketStale, missing: s.missing,
    parts: s.parts.map((p) => ({ key: p.key, raw: p.raw, mapped: p.mapped, weight: p.weight, effectiveWeight: p.effectiveWeight })),
    inputs: s.inputs,
  };

  // ---------------------------------------------------------------- E
  line('场景 E：单源挂掉（只让炸板池挂，其它源必须照常）');
  globalThis.fetch = async function patchedFetch(url, opts) {
    if (String(url).includes('/getTopicZBPool')) throw new TypeError('fetch failed (injected zb)');
    return realFetch(url, opts);
  };
  try {
    const rE = await getPool({ cacheDir: null, force: true, logger, billboard: { ok: false, rows: [] } });
    const p = rE.pool;
    console.log(`  degraded=${p.degraded} errors=${JSON.stringify(p.errors)}`);
    console.log(`  counts=${JSON.stringify(p.counts)}`);
    console.log(`  炸板缺失为 null（不是 0）: ${bool(p.counts.broken === null)}`);
    console.log(`  其它源照常: 涨停 ${p.counts.limitUp} / 跌停 ${p.counts.limitDown} / 宽度 ${p.breadth.up}↑${p.breadth.down}↓ / 热榜 ${p.counts.thsHot} -> ${bool(p.counts.limitUp !== null && p.counts.limitDown !== null && p.counts.thsHot !== null)}`);
    report.scenarios.singleSourceDown = {
      degraded: p.degraded, errors: p.errors, counts: p.counts,
      brokenIsNull: p.counts.broken === null,
      othersOk: p.counts.limitUp !== null && p.counts.limitDown !== null && p.counts.thsHot !== null,
    };
  } finally {
    globalThis.fetch = realFetch;
  }

  // ---------------------------------------------------------------- F
  line('场景 F：三路全挂（情绪必须 ok:false，且不得写缓存）');
  const sentiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-senti-'));
  globalThis.fetch = async function allPush2exDown(url) {
    if (String(url).includes('push2ex.eastmoney.com')) throw new TypeError('fetch failed (injected push2ex)');
    return realFetch(url);
  };
  try {
    const rF = await getSentiment({ cacheDir: sentiDir, pool: null, fetch: true, logger });
    console.log(`  ok=${rF.ok} report=${rF.report ? '有' : 'null'} errors=${JSON.stringify(rF.errors)}`);
    const wrote = fs.existsSync(path.join(sentiDir, '.newsradar-sentiment.json'));
    console.log(`  是否写缓存: ${wrote ? '是（不该）' : '否（正确）'} -> ${bool(!wrote)}`);
    console.log(`  明确失败: ${bool(rF.ok === false && rF.report === null)}`);
    report.scenarios.allThreeDown = { ok: rF.ok, wroteCache: wrote, errors: rF.errors };
  } finally {
    globalThis.fetch = realFetch;
  }

  // ---------------------------------------------------------------- G
  line('场景 G：单路失败走缺失归一（只让涨跌分布挂）');
  globalThis.fetch = async function fenbuDown(url, opts) {
    if (String(url).includes('/getTopicZDFenBu')) throw new TypeError('fetch failed (injected fenbu)');
    return realFetch(url, opts);
  };
  try {
    // ⚠️ 必须用独立空目录：cacheDir:null 会落到 NR_CACHE_DIR（场景 C 写过同一份），
    //    那样会读到缓存里的完整分数，根本走不到抓取分支。
    const sentiDirG = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-senti-g-'));
    const rG = await getSentiment({ cacheDir: sentiDirG, pool: null, fetch: true, logger });
    const sG = rG.report;
    console.log(`  ok=${rG.ok} score=${sG.score} tier=${sG.tier ? sG.tier.label : 'null'} degraded=${sG.degraded}`);
    console.log(`  missing=${JSON.stringify(sG.missing)} -> ${bool(sG.missing.includes('up') && sG.missing.includes('down') && !sG.missing.includes('limitUp'))}`);
    console.log(`  parts=${sG.parts.map((p) => p.key).join('/')}（涨跌比应缺席，其余照算）`);
    console.log(`  有效权重合计=${sG.parts.reduce((a, p) => a + p.effectiveWeight, 0).toFixed(4)}（应为 1）`);
    report.scenarios.partialMissing = {
      ok: rG.ok, score: sG.score, tier: sG.tier ? sG.tier.label : null, degraded: sG.degraded,
      missing: sG.missing, partKeys: sG.parts.map((p) => p.key),
      weightSum: Number(sG.parts.reduce((a, p) => a + p.effectiveWeight, 0).toFixed(4)),
    };
  } finally {
    globalThis.fetch = realFetch;
  }

  // ---------------------------------------------------------------- H
  line('场景 H：非交易时段行为');
  const now = new Date();
  const phase = marketPhase(now);
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  console.log(`  现在 ${hhmm}  phase=${phase}  isQuoteTime=${isQuoteTime(now)}  shouldFetchQuotes=${shouldFetchQuotes(now)}`);
  console.log(`  shouldFetchPool(数据已对齐)=${shouldFetchPool(now, { poolAgeMs: 600_000, stale: false })}`);
  console.log(`  shouldFetchPool(数据未对齐, 5 分钟前刷过)=${shouldFetchPool(now, { poolAgeMs: 5 * 60_000, stale: true })}`);
  console.log(`  shouldFetchPool(数据未对齐, 30 分钟前刷过)=${shouldFetchPool(now, { poolAgeMs: 30 * 60_000, stale: true })}`);
  console.log(`  池子日期滞后时 marketStale=true -> 不把收盘定格伪装成实时: ${bool(buildSentimentReport({ inputs: { up: 1, down: 1, limitUp: 1, broken: 1, maxBoard: 2 }, now, phase, dataDate: '20261120' }).marketStale === true)}`);
  report.scenarios.marketHours = {
    hhmm, phase, isQuoteTime: isQuoteTime(now), shouldFetchQuotes: shouldFetchQuotes(now),
    poolAligned: shouldFetchPool(now, { poolAgeMs: 600_000, stale: false }),
    poolStaleRecent: shouldFetchPool(now, { poolAgeMs: 5 * 60_000, stale: true }),
    poolStaleOld: shouldFetchPool(now, { poolAgeMs: 30 * 60_000, stale: true }),
  };

  // ---------------------------------------------------------------- I
  line('场景 I：同花顺 v token');
  resetThsTokenCache();
  const t1 = issueThsToken();
  const st1 = thsTokenStatus();
  const t2 = issueThsToken();
  const st2 = thsTokenStatus();
  const t3 = issueThsToken({ force: true });
  console.log(`  token 长度=${t1.length}（应为 ${THS_TOKEN_LEN}）-> ${bool(t1.length === THS_TOKEN_LEN)}`);
  console.log(`  前两次复用同一个 token: ${bool(t1 === t2)}  uses: ${st1.uses} -> ${st2.uses}`);
  console.log(`  强制轮换后换了新 token: ${bool(t3 !== t1)}`);
  console.log(`  日志脱敏: ${maskToken(t1)}`);
  const hot = await fetchThsHot({ logger });
  console.log(`  热榜: ok=${hot.ok} count=${hot.count} tokenStatus=${JSON.stringify(hot.tokenStatus)}`);
  if (hot.rows[0]) console.log(`  榜首: ${hot.rows[0].name}(${hot.rows[0].code}) 热度=${hot.rows[0].hotRate} 涨跌=${hot.rows[0].changePct}%`);
  report.scenarios.thsToken = {
    lenOk: t1.length === THS_TOKEN_LEN, reused: t1 === t2, uses: [st1.uses, st2.uses],
    rotated: t3 !== t1, masked: maskToken(t1), hot: { ok: hot.ok, count: hot.count, error: hot.error },
    top: hot.rows[0] ? { name: hot.rows[0].name, code: hot.rows[0].code, hotRate: hot.rows[0].hotRate } : null,
  };

  // ---------------------------------------------------------------- J
  line('场景 J：池子全源挂掉（必须 ok:false + degraded，全 null 而不是假空）');
  const poolDirJ = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-pool-j-'));
  globalThis.fetch = async function everythingDown(url) {
    if (String(url).includes('eastmoney.com') || String(url).includes('10jqka.com.cn')) {
      throw new TypeError('fetch failed (injected all)');
    }
    return realFetch(url);
  };
  try {
    const pJ = await buildPool({ cacheDir: poolDirJ, thsEnabled: true, logger });
    console.log(`  ok=${pJ.ok} degraded=${pJ.degraded} errors=${JSON.stringify(pJ.errors)}`);
    console.log(`  counts=${JSON.stringify(pJ.counts)}`);
    console.log(`  全部为 null（不是 0）: ${bool(Object.values(pJ.counts).every((v) => v === null || v === 0) && pJ.counts.limitUp === null && pJ.counts.broken === null && pJ.counts.limitDown === null)}`);
    console.log(`  明确失败而非假空: ${bool(pJ.ok === false && pJ.degraded === true && pJ.counts.limitUp === null)}`);
    report.scenarios.allSourcesDown = { ok: pJ.ok, degraded: pJ.degraded, counts: pJ.counts, errors: pJ.errors };
  } finally {
    globalThis.fetch = realFetch;
  }

  fs.mkdirSync(shotsDir, { recursive: true });
  const out = path.join(shotsDir, 'probe-hotpool.json');
  fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n报告已写入 ${out}`);
}

main().catch((err) => {
  console.error('探针失败：', err);
  process.exitCode = 1;
});
