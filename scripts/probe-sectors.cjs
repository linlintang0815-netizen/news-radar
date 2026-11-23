'use strict';

/**
 * 板块数据层探针 —— 在 node 里直接调抓取函数，实测贴数字。
 *
 * 用法：
 *   $env:TENCENT_WESK_TOKEN='<64 字符>'; $env:TENCENT_WESK_DEV_ID='<36 字符>'
 *   node scripts/probe-sectors.cjs
 *
 * 可选：
 *   --no-fundflow    跳过同花顺 B3 全市场资金流（约 105 页 / 1 req/s，~2 分钟）
 *   --keep           跑完不删临时缓存目录（默认删）
 *
 * 验证项（对应任务 4）：
 *   ① 板块数（行业/概念各多少）
 *   ② 前 5 名数值
 *   ③ 成分股落盘字节数与行数
 *   ④ 缓存命中（二次不重新拉）
 *   ⑤ 单源挂掉时其它照常
 *   ⑥ 重启后从缓存恢复
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sectorCache = require(path.join(ROOT, 'src/main/sector-cache'));
const sectorNet = require(path.join(ROOT, 'src/main/sector-net'));
const sectorThs = require(path.join(ROOT, 'src/main/sector-ths'));
const sectorSources = require(path.join(ROOT, 'src/main/sector-sources'));
const sectorEngine = require(path.join(ROOT, 'src/main/sector-engine'));

const args = new Set(process.argv.slice(2));
const SKIP_FUNDFLOW = args.has('--no-fundflow');
const KEEP = args.has('--keep');

const DIR = path.join(os.tmpdir(), `nr-probe-sectors-${process.pid}`);
fs.mkdirSync(DIR, { recursive: true });

const token = process.env.TENCENT_WESK_TOKEN || '';
const devId = process.env.TENCENT_WESK_DEV_ID || '';

function log(level, msg) {
  const tag = level === 'warn' ? 'WARN' : level === 'error' ? 'ERR ' : 'INFO';
  console.log(`  [${tag}] ${msg}`);
}
const logger = (level, msg) => log(level, msg);

function section(n, title) {
  console.log(`\n${'='.repeat(72)}\n${n}. ${title}\n${'='.repeat(72)}`);
}

function line(label, value) {
  console.log(`  ${label.padEnd(22)} ${value}`);
}

/** 包装 fetch：统计每个 host 的调用次数，可按 host 注入失败。 */
function makeFetchImpl({ failHosts = [], counter } = {}) {
  const failSet = new Set(failHosts.map((h) => String(h).toLowerCase()));
  return async function probedFetch(url, init) {
    const host = sectorNet.hostOf(url).toLowerCase();
    counter.total += 1;
    counter.byHost[host] = (counter.byHost[host] || 0) + 1;
    if (failSet.has(host)) {
      const e = new Error(`probe 注入失败：${host}`);
      e.code = 'PROBE_INJECTED';
      throw e;
    }
    return globalThis.fetch(url, init);
  };
}

function buildCache() {
  return sectorCache.createSectorCache({ dir: DIR, logger });
}

function buildLimiter() {
  return sectorNet.createRateLimiter({ maxPerSec: 4, burst: 8 });
}

function buildDirectory(fetchImpl) {
  return sectorSources.createSectorDirectory({
    cache: buildCache(),
    limiter: buildLimiter(),
    logger,
    token,
    devId,
    fetchImpl,
  });
}

function fmtMoney(v) {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(0)}万`;
  return String(Math.round(v));
}

function fileInfo(file) {
  try {
    const st = fs.statSync(file);
    return { bytes: st.size, kb: (st.size / 1024).toFixed(1) };
  } catch {
    return { bytes: 0, kb: '0.0' };
  }
}

function printTop5(tab) {
  console.log(`  ${tab.title}榜 前 5 名（共 ${tab.count} 个）：`);
  console.log(`    ${'#'.padEnd(4)}${'名称'.padEnd(14)}${'涨跌幅'.padEnd(10)}${'主力净额'.padEnd(12)}${'成交额'.padEnd(12)}${'强度'.padEnd(6)}`);
  for (const r of tab.rows.slice(0, 5)) {
    const name = String(r.name || '—').slice(0, 12);
    console.log(
      `    ${String(r.rank).padEnd(4)}${name.padEnd(14)}${String(r.changePct == null ? '—' : r.changePct.toFixed(2) + '%').padEnd(10)}`
      + `${fmtMoney(r.mainNetInflow).padEnd(12)}${fmtMoney(r.amount).padEnd(12)}${r.strength == null ? '—' : (r.strength * 100).toFixed(0)}`,
    );
    if (r.fundMissing) console.log(`        └ 资金流缺失（fundMissing=true，界面显示「—」）`);
  }
}

async function main() {
  console.log(`板块数据层探针 · node ${process.version} · ${new Date().toISOString()}`);
  console.log(`临时缓存目录：${DIR}`);
  line('A4/A5 token', token ? `已注入（${token.length} 字符）` : '未提供 → A4/A5 将降级');
  line('A4/A5 dev_id', devId ? `已注入（${devId.length} 字符）` : '未提供');
  line('B3 全市场资金流', SKIP_FUNDFLOW ? '跳过（--no-fundflow）' : '执行一轮（约 105 页）');

  // ---------------------------------------------------------------- ① 字典
  section('①', '板块字典（A5）与成分股（A4）落盘');
  const counterA = { total: 0, byHost: {} };
  const dirA = buildDirectory(makeFetchImpl({ counter: counterA }));
  const t0 = Date.now();
  const boards = await dirA.ensureBoards({ force: true });
  if (!boards.ok) {
    log('error', `A5 字典抓取失败：${boards.code} ${boards.error?.message || ''}`);
    console.log('  → 无法继续验证成分股，退出。');
    process.exitCode = 1;
    return;
  }
  const boardsMs = Date.now() - t0;
  const byKind = {};
  for (const b of boards.rows) byKind[b.kind] = (byKind[b.kind] || 0) + 1;
  line('板块总数', boards.rows.length);
  line('按类型', Object.entries(byKind).map(([k, v]) => `${k}=${v}`).join(' '));
  line('按 level', Object.entries(boards.rows.reduce((a, b) => { a[`${b.kind}/L${b.level}`] = (a[`${b.kind}/L${b.level}`] || 0) + 1; return a; }, {})).map(([k, v]) => `${k}=${v}`).join(' '));
  line('耗时', `${boardsMs}ms`);
  line('HTTP 请求', `${counterA.total} 次 ${JSON.stringify(counterA.byHost)}`);
  const boardsInfo = fileInfo(buildCache().boardsPath);
  line('落盘文件', `${path.basename(buildCache().boardsPath)} ${boardsInfo.bytes}B（${boardsInfo.kb}KB）`);
  const rawBoards = JSON.parse(fs.readFileSync(buildCache().boardsPath, 'utf8'));
  line('落盘形状', `rows=${rawBoards.rows.length} version=${rawBoards.version} at=${new Date(rawBoards.at).toISOString()}`);

  // ---------------------------------------------------------------- ③ 成分股
  section('③', '成分股落盘字节数与行数（A4）');
  const counterM = { total: 0, byHost: {} };
  const dirM = buildDirectory(makeFetchImpl({ counter: counterM }));
  const t1 = Date.now();
  const members = await dirM.ensureMembers({ force: true, boardsRows: boards.rows });
  if (!members.ok) {
    log('error', `A4 成分股抓取失败：${members.code} ${members.error?.message || ''}`);
  } else {
    line('成分股行数', members.rows);
    line('覆盖板块数', members.sectors);
    line('耗时', `${Date.now() - t1}ms（单请求拿全量）`);
    line('HTTP 请求', `${counterM.total} 次 ${JSON.stringify(counterM.byHost)}`);
    const info = fileInfo(buildCache().membersPath);
    line('落盘文件', `${path.basename(buildCache().membersPath)} ${info.bytes}B（${info.kb}KB）`);
    const raw = JSON.parse(fs.readFileSync(buildCache().membersPath, 'utf8'));
    line('落盘形状', `count=${raw.count} sectors=${Object.keys(raw.rows).length} version=${raw.version}`);
    const sample = Object.entries(raw.rows).slice(0, 3);
    for (const [sectorId, obj] of sample) {
      line(`样本 ${sectorId}`, `${Object.keys(obj).length} 只，如 ${Object.entries(obj).slice(0, 3).map(([c, n]) => `${c}/${n}`).join(' ')}`);
    }
  }

  // ---------------------------------------------------------------- ② 排行
  section('②', '板块排行（A1 行情 + A2 资金流）');
  const counter1 = { total: 0, byHost: {} };
  const fetch1 = makeFetchImpl({ counter: counter1 });
  const rankAt = Date.now();
  const rankRows = {};
  for (const kind of ['industry', 'concept', 'area']) {
    try {
      const r = await sectorSources.fetchTencentRank({ kind, limiter: buildLimiter(), logger, fetchImpl: fetch1 });
      rankRows[kind] = r.rows;
      line(`A1 ${kind}`, `${r.rows.length} 行（t=${r.t}，${Date.now() - rankAt}ms 起累计）`);
    } catch (e) {
      log('error', `A1 ${kind} 失败：${e.message}`);
      rankRows[kind] = [];
    }
  }
  let a2 = null;
  try {
    a2 = await sectorSources.fetchTencentBoardIndex({ limiter: buildLimiter(), logger, fetchImpl: fetch1 });
    line('A2 资金流覆盖', `${a2.byCode.size} 个板块 / ${a2.lists} 个榜单`);
  } catch (e) {
    log('error', `A2 失败：${e.message}`);
  }

  // 组装引擎出数（用同一份缓存目录）
  const counterE = { total: 0, byHost: {} };
  const fetchE = makeFetchImpl({ counter: counterE });
  const client = sectorThs.createThsClient({ logger, fetchImpl: fetchE });
  const fundflow = sectorThs.createThsFundFlow({
    cacheDir: DIR, logger, limiter: buildLimiter(), client,
  });
  // --no-fundflow：只跳过 B3 全量抓取，聚合函数照旧可用。
  const fundflowForEngine = SKIP_FUNDFLOW
    ? { ...fundflow, fetchAll: async () => ({ ok: false, skipped: true, rows: new Map(), complete: false }) }
    : fundflow;
  const engine = sectorEngine.createSectorEngine({
    cacheDir: DIR,
    logger,
    limiter: buildLimiter(),
    cache: buildCache(),
    client,
    fundflow: fundflowForEngine,
    directory: buildDirectory(fetchE),
    fetchImpl: fetchE,
    refreshIntervalMs: 10 * 60_000,
    fundflowIntervalMs: 10 * 60_000,
  });

  const t2 = Date.now();
  // ③ 刚把字典/成分股写进同一缓存目录，这里用 force:false 验证「走缓存 + 只补 A1/A2」。
  const first = await engine.poll({ force: false });
  line('引擎首刷', `${first.ok ? 'ok' : 'failed'}，${Date.now() - t2}ms，HTTP ${counterE.total} 次`);
  const payload = first.payload || {};
  for (const tab of payload.tabs || []) {
    line(`榜 ${tab.title}`, `${tab.count} 个，无资金流 ${tab.fundMissing} 个，成分股聚合 ${tab.memberSum} 个`);
  }
  for (const tab of payload.tabs || []) printTop5(tab);

  // ---------------------------------------------------------------- ④ 缓存命中
  section('④', '缓存命中：二次拉取不重拉字典/成分股（A1/A2 是行情，每轮必拉）');
  const before = counterE.total;
  const dirStatusBefore = engine.status().directory;
  const t3 = Date.now();
  const second = await engine.poll({ force: false });
  const after = counterE.total;
  line('二次轮询', `${second.ok ? 'ok' : 'failed'}，${Date.now() - t3}ms`);
  line('HTTP 请求增量', `${after - before} 次（A1×3 + A2 行情刷新，属正常）`);
  const dirStatusAfter = engine.status().directory;
  line('字典命中次数', `${dirStatusBefore.boardCacheHits} → ${dirStatusAfter.boardCacheHits}`);
  line('成分股命中次数', `${dirStatusBefore.memberCacheHits} → ${dirStatusAfter.memberCacheHits}`);
  const boardFetchDelta = dirStatusAfter.boardFetches - dirStatusBefore.boardFetches;
  const memberFetchDelta = dirStatusAfter.memberFetches - dirStatusBefore.memberFetches;
  line('字典网络抓取增量', `${boardFetchDelta}（期望 0）`);
  line('成分股网络抓取增量', `${memberFetchDelta}（期望 0）`);
  line('结论', boardFetchDelta === 0 && memberFetchDelta === 0
    ? '通过：二次未重拉字典/成分股（只刷了 A1/A2 行情）'
    : `未通过：字典 +${boardFetchDelta} 次、成分股 +${memberFetchDelta} 次`);

  // ---------------------------------------------------------------- ⑤ 单源挂掉
  section('⑤', '单源挂掉时其它照常');
  const counter5 = { total: 0, byHost: {} };
  const fetch5 = makeFetchImpl({ failHosts: ['proxy.finance.qq.com'], counter: counter5 });
  const engine5 = sectorEngine.createSectorEngine({
    cacheDir: DIR,
    logger,
    limiter: buildLimiter(),
    cache: buildCache(),
    client: sectorThs.createThsClient({ logger, fetchImpl: fetch5 }),
    fundflow: sectorThs.createThsFundFlow({ cacheDir: DIR, logger, limiter: buildLimiter(), client: sectorThs.createThsClient({ logger, fetchImpl: fetch5 }) }),
    directory: buildDirectory(fetch5),
    fetchImpl: fetch5,
    refreshIntervalMs: 10 * 60_000,
  });
  const d5 = await engine5.ensureDirectory({ force: false });
  const m5 = await engine5.ensureMembers({ force: false });
  line('腾讯全挂时字典', `${d5.ok ? `ok，${d5.rows.length} 个，from=${d5.from}` : `失败 ${d5.code}`}`);
  line('腾讯全挂时成分股', `${m5.ok ? `ok，${m5.sectors} 板块，from=${m5.from}` : `失败 ${m5.code}`}`);
  line('腾讯全挂时引擎', `${(await engine5.poll({ force: false })).ok ? 'ok' : 'failed'}`);
  line('错误记录', JSON.stringify(engine5.status().errors || {}));
  line('结论', d5.from === 'disk' && m5.from === 'disk'
    ? '通过：腾讯全挂仍从落盘缓存恢复字典/成分股'
    : '未通过：未能从落盘恢复');
  await engine5.stop();

  const counter5b = { total: 0, byHost: {} };
  const fetch5b = makeFetchImpl({ failHosts: ['data.10jqka.com.cn'], counter: counter5b });
  const engine5b = sectorEngine.createSectorEngine({
    cacheDir: DIR,
    logger,
    limiter: buildLimiter(),
    cache: buildCache(),
    client: sectorThs.createThsClient({ logger, fetchImpl: fetch5b }),
    fundflow: sectorThs.createThsFundFlow({ cacheDir: DIR, logger, limiter: buildLimiter(), client: sectorThs.createThsClient({ logger, fetchImpl: fetch5b }) }),
    directory: buildDirectory(fetch5b),
    fetchImpl: fetch5b,
    refreshIntervalMs: 10 * 60_000,
  });
  const r5b = await engine5b.poll({ force: false });
  line('同花顺挂掉时引擎', `${r5b.ok ? 'ok' : 'failed'}`);
  line('A1 榜是否还在', (r5b.payload?.tabs || []).map((t) => `${t.title}=${t.count}`).join(' ') || '(空)');
  line('结论', (r5b.payload?.tabs || []).length ? '通过：同花顺挂掉 A1 排行照常' : '未通过');
  await engine5b.stop();

  // ---------------------------------------------------------------- ⑥ 重启恢复
  section('⑥', '重启后从缓存恢复（新引擎实例 + 全网络失败）');
  const counter6 = { total: 0, byHost: {} };
  const fetch6 = makeFetchImpl({ failHosts: ['proxy.finance.qq.com', 'data.10jqka.com.cn', 'q.10jqka.com.cn', 'qt.gtimg.cn'], counter: counter6 });
  const dir6 = buildDirectory(fetch6);
  const restoredBoards = await dir6.ensureBoards({ force: false });
  const restoredMembers = await dir6.ensureMembers({ force: false });
  line('字典恢复', `${restoredBoards.ok ? `ok，${restoredBoards.rows.length} 个，from=${restoredBoards.from}` : `失败 ${restoredBoards.code}`}`);
  line('成分股恢复', `${restoredMembers.ok ? `ok，${restoredMembers.sectors} 板块，from=${restoredMembers.from}` : `失败 ${restoredMembers.code}`}`);
  line('网络请求', `${counter6.total} 次（期望 0）`);
  line('结论', restoredBoards.from === 'disk' && restoredMembers.from === 'disk' && counter6.total === 0
    ? '通过：重启后纯从落盘缓存恢复，未发一次网络请求'
    : '未通过');

  // ---------------------------------------------------------------- B3
  if (!SKIP_FUNDFLOW) {
    section('B3', '同花顺全市场个股资金流（成分股聚合用）');
    const counterB = { total: 0, byHost: {} };
    const clientB = sectorThs.createThsClient({ logger, fetchImpl: makeFetchImpl({ counter: counterB }) });
    const ff = sectorThs.createThsFundFlow({
      cacheDir: DIR, logger, limiter: sectorNet.createRateLimiter({ maxPerSec: 2, burst: 2 }), client: clientB,
    });
    const t4 = Date.now();
    const r = await ff.fetchAll({});
    line('结果', `${r.ok ? 'ok' : 'failed'} complete=${r.complete} rows=${r.rows.size} 页=${r.page}/${r.totalPages}`);
    line('耗时', `${((Date.now() - t4) / 1000).toFixed(1)}s`);
    line('HTTP 请求', `${counterB.total} 次 ${JSON.stringify(counterB.byHost)}`);
    line('token', JSON.stringify(clientB.status()));
    const snap = ff.snapshot();
    line('快照', `from=${snap.from} count=${Object.keys(snap.rows || {}).length} at=${snap.at ? new Date(snap.at).toISOString() : '—'}`);
    if (r.ok && r.complete && members.ok) {
      const agg = ff.aggregateSectorFunds({ sectorId: 'sample', codes: members.bySector[0].codes }, r.rows);
      line('聚合样本', `${members.bySector[0].sectorId}：${JSON.stringify(agg)}`);
    }
  }

  // ---------------------------------------------------------------- ⑦ 聚合覆盖率
  if (!SKIP_FUNDFLOW) {
    section('⑦', '成分股聚合资金流的实际覆盖率（B3 落盘后重新 rebuild）');
    const counter7 = { total: 0, byHost: {} };
    const fetch7 = makeFetchImpl({ failHosts: ['data.10jqka.com.cn', 'q.10jqka.com.cn'], counter: counter7 });
    const client7 = sectorThs.createThsClient({ logger, fetchImpl: fetch7 });
    const ff7 = sectorThs.createThsFundFlow({ cacheDir: DIR, logger, limiter: buildLimiter(), client: client7 });
    // 快照与聚合函数照用，但不让它再发一轮 B3（避免反复全量拉）。
    const ff7ForEngine = { ...ff7, fetchAll: async () => ({ ok: false, skipped: true, rows: new Map(), complete: false }) };
    const engine7 = sectorEngine.createSectorEngine({
      cacheDir: DIR,
      logger,
      limiter: buildLimiter(),
      cache: buildCache(),
      client: client7,
      fundflow: ff7ForEngine,
      directory: buildDirectory(fetch7),
      fetchImpl: fetch7,
      refreshIntervalMs: 10 * 60_000,
      fundflowIntervalMs: 10 * 60_000,
    });
    const r7 = await engine7.poll({ force: false });
    line('轮询', `${r7.ok ? 'ok' : 'failed'}，网络请求 ${counter7.total} 次（同花顺已挂，只该有 A1/A2）`);
    const snap7 = ff7.snapshot();
    line('B3 快照', `from=${snap7.from} count=${Object.keys(snap7.rows || {}).length}`);
    // 成分股是后台加载的，等它落地后再 rebuild 一次才有聚合数。
    await new Promise((rs) => setTimeout(rs, 2000));
    const r7b = await engine7.poll({ force: false });
    const tabs7 = r7b.payload?.tabs || [];
    for (const tab of tabs7) {
      const withMembers = tab.rows.filter((x) => !x.fundMissing);
      line(`榜 ${tab.title}`, `${tab.count} 个：有资金流 ${withMembers.length}，缺失 ${tab.fundMissing}，其中成分股聚合 ${tab.memberSum}`);
    }
    printTop5(tabs7[0]);
    // 覆盖率：所有「成分股聚合」上的 covered/memberCount
    let covSum = 0;
    let covN = 0;
    let full = 0;
    const membersMap = new Map((members.ok ? members.bySector : []).map((x) => [x.sectorId, x.codes]));
    for (const [sectorId, codes] of membersMap) {
      const agg = ff7.aggregateSectorFunds({ sectorId, codes }, snap7.rows || {});
      if (!agg) continue;
      covN += 1;
      covSum += agg.coverage;
      if (agg.complete) full += 1;
    }
    line('可聚合板块', `${covN} 个（字典 ${membersMap.size} 个）`);
    line('平均覆盖率', `${covN ? (covSum / covN * 100).toFixed(1) : '0'}%`);
    line('覆盖率 100% 的板块', `${full} 个`);
    await engine7.stop();
  }

  console.log(`\n${'='.repeat(72)}`);
  console.log(`探针结束。临时目录 ${KEEP ? '保留' : '已清理'}：${DIR}`);
  if (!KEEP) fs.rmSync(DIR, { recursive: true, force: true });
}

main().catch((e) => {
  console.error('探针异常：', e);
  process.exitCode = 1;
});
