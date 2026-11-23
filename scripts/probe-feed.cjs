'use strict';

/**
 * 端侧快讯数据层探针 —— 在 node 里直接调抓取函数，不启 Electron、不连服务器。
 *
 * 跑法：node scripts/probe-feed.cjs
 *
 * 覆盖 5 件事（对应交付要求）：
 *  ① 5 个源各自成功 / 失败状态
 *  ② 总条数
 *  ③ 去重前后条数对比（rawTotal vs fresh，dupes 为合并掉的副本）
 *  ④ 单源挂掉时其它源照常 —— 用 monkeypatch globalThis.fetch 注入失败，
 *     **不改仓库任何代码**（fetch-sources.js:221 用的是全局 fetch，所以这里替换有效）
 *  ⑤ 缓存确实落盘，且第二个引擎实例能读回来（模拟应用重启）
 *  ＋ 去重窗口锚点自检：证明窗口锚在条目自身时间上，而不是本轮 tick 时刻
 *
 * 输出同时写到 _shots/probe-feed.json（已 gitignore）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFeed } = require('../src/main/feed');
const { SOURCES, fetchAllSources } = require('../src/main/feed-sources');

const realFetch = globalThis.fetch;
const shotsDir = path.join(__dirname, '..', '_shots');

function line(title) {
  console.log(`\n=== ${title} ===`);
}

function sourceTable(sources) {
  console.log('源'.padEnd(10), '状态'.padEnd(8), '条数'.padEnd(6), '耗时'.padEnd(8), '说明');
  for (const s of sources) {
    const state = s.ok ? 'OK' : s.skipped ? 'SKIP' : 'FAIL';
    const note = s.ok ? '' : s.error || '';
    console.log(
      String(s.name).padEnd(10),
      state.padEnd(8),
      String(s.count == null ? 0 : s.count).padEnd(6),
      `${s.ms}ms`.padEnd(8),
      note,
    );
  }
}

function engineLogger(level, message) {
  if (level === 'warn') console.log(`  [warn] ${message}`);
}

async function main() {
  const report = { at: new Date().toISOString(), scenarios: {} };

  // ---------------------------------------------------------------- ① ② ③
  line('场景 A：正常一轮（5 源并发 + 去重 + 落盘）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-feed-'));
  const cacheFile = path.join(tmp, 'feed-cache.json');
  const engine = createFeed({ cacheDir: tmp, logger: engineLogger });
  const resultA = await engine.poll();
  const statusA = engine.status();

  sourceTable(statusA.sources);
  console.log(`\n原始条数（去重前）: ${resultA.rawTotal}`);
  console.log(`本轮新增（去重后）: ${resultA.fresh}  其中新消息 ${resultA.newCount}`);
  console.log(`合并掉的副本      : ${resultA.dupes}`);
  console.log(`内存总条数        : ${statusA.itemCount}`);
  console.log(`源正常            : ${resultA.okCount}/${resultA.total}，跳过 ${resultA.skippedCount}`);
  console.log(`耗时              : ${resultA.ms}ms`);
  console.log(`校验 raw = fresh + dupes: ${resultA.rawTotal} = ${resultA.fresh} + ${resultA.dupes} -> ${resultA.rawTotal === resultA.fresh + resultA.dupes ? '通过' : '不符'}`);

  const cacheExists = fs.existsSync(cacheFile);
  const cacheBytes = cacheExists ? fs.statSync(cacheFile).size : 0;
  console.log(`\n缓存文件: ${cacheFile}`);
  console.log(`  落盘: ${cacheExists ? '是' : '否'}  大小: ${cacheBytes} 字节  version: ${engine.cacheInfo().loaded ? 1 : '—'}`);
  report.scenarios.normal = {
    sources: statusA.sources,
    rawTotal: resultA.rawTotal,
    fresh: resultA.fresh,
    newCount: resultA.newCount,
    dupes: resultA.dupes,
    itemCount: statusA.itemCount,
    okCount: resultA.okCount,
    skippedCount: resultA.skippedCount,
    ms: resultA.ms,
    cacheExists,
    cacheBytes,
    cachePath: cacheFile,
  };

  // ---------------------------------------------------------------- ⑤
  line('场景 B：读同一个缓存目录（模拟应用重启）');
  const engine2 = createFeed({ cacheDir: tmp, logger: engineLogger });
  const info2 = engine2.cacheInfo();
  const resultB = await engine2.poll();
  console.log(`二次读取: 恢复 ${info2.items} 条，文件 ${info2.bytes} 字节，写入于 ${info2.at}`);
  console.log(`第二轮原始条数 ${resultB.rawTotal} → 新增 ${resultB.fresh}（缓存里已有，所以应远小于原始条数）`);
  // 缓存命中的判据：恢复出来的那些条目这一轮没有被重新加一遍。
  const cacheHit = info2.loaded && info2.items > 0 && resultB.fresh <= resultB.rawTotal - info2.items;
  console.log(`缓存命中: ${cacheHit ? '通过' : '不符'}（恢复 ${info2.items} 条，重新新增只有 ${resultB.fresh} 条）`);
  report.scenarios.cacheReload = {
    restored: info2.items,
    bytes: info2.bytes,
    rawTotal: resultB.rawTotal,
    fresh: resultB.fresh,
    itemCount: engine2.status().itemCount,
  };

  // ---------------------------------------------------------------- ④
  line('场景 C：单源挂掉（注入 jin10 失败，其它源必须照常）');
  const failHost = 'flash-api.jin10.com';
  globalThis.fetch = async function patchedFetch(url, opts) {
    if (String(url).includes(failHost)) {
      throw new TypeError('fetch failed (injected)');
    }
    return realFetch(url, opts);
  };
  try {
    const engine3 = createFeed({ cacheDir: null, logger: engineLogger });
    const resultC = await engine3.poll();
    sourceTable(engine3.status().sources);
    console.log(`\n总条数: ${engine3.status().itemCount}（其它 4 源照常出数）`);
    console.log(`单源失败不影响其它源: ${resultC.okCount === 4 && engine3.status().itemCount > 0 ? '通过' : '不符'}`);
    const jin10 = engine3.status().sources.find((s) => s.id === 'jin10');
    console.log(`被注入的源: ${jin10.name} ok=${jin10.ok} 错误=${jin10.error}`);
    report.scenarios.singleSourceDown = {
      sources: engine3.status().sources,
      okCount: resultC.okCount,
      itemCount: engine3.status().itemCount,
      injected: 'jin10',
      injectedError: jin10.error,
    };
  } finally {
    globalThis.fetch = realFetch;
  }

  // 全挂：也不能吐出假数据
  line('场景 D：全部源挂掉（必须明确报错，不能返回假空）');
  globalThis.fetch = async function allDown() {
    throw new TypeError('fetch failed (injected all)');
  };
  try {
    const engine4 = createFeed({ cacheDir: null, logger: engineLogger });
    const resultD = await engine4.poll();
    sourceTable(engine4.status().sources);
    console.log(`\n总条数: ${engine4.status().itemCount}（应为 0）`);
    console.log(`每个源都有中文错误: ${engine4.status().sources.every((s) => s.ok === false && s.error) ? '通过' : '不符'}`);
    report.scenarios.allDown = {
      sources: engine4.status().sources,
      itemCount: engine4.status().itemCount,
    };
  } finally {
    globalThis.fetch = realFetch;
  }

  // ---------------------------------------------------------------- ＋ 锚点自检
  line('场景 E：去重窗口锚在条目自身时间（线上修过的锚点 bug）');
  const probeEngine = createFeed({ cacheDir: null });
  const { newsNormalizedText, isSameNewsEvent } = probeEngine;
  const now = Date.now();
  // 两条「同一件事、写法不同」的快讯：归一化后不相等、也不是前缀关系，
  // 只能靠 bigram 模糊匹配 —— 这样时间窗才有意义（完全相同的文本走的是
  // 无窗口的「完全相等」判据，测不出锚点）。
  const textA = '央行开展5000亿元中期借贷便利操作';
  const textB = '央行超额续作5000亿元中期借贷便利操作';
  const na = newsNormalizedText(textA);
  const nb = newsNormalizedText(textB);
  // A 是 40 分钟前那条，B 是 32 分钟前那条：两条相隔 8 分钟，是同一条新闻。
  const a = { nt: na, ts: now - 40 * 60_000 };
  const b = { nt: nb, ts: now - 32 * 60_000 };
  const anchoredCorrect = isSameNewsEvent(b, a);
  // 错误做法：把窗口锚在本轮 tick 时刻 t0=now 上。
  const aWrong = { nt: na, ts: now };
  const anchoredWrong = isSameNewsEvent(b, aWrong);
  console.log(`两条相隔 8 分钟的同事件快讯：锚在条目自身时间 -> ${anchoredCorrect ? '判为同一条（合并）' : '判为不同（漏合并）'}`);
  console.log(`同样两条，锚在本轮 tick 时刻 -> ${anchoredWrong ? '判为同一条' : '判为不同（这就是锚点 bug 的后果：漏合并）'}`);
  console.log(`锚点自检: ${anchoredCorrect && !anchoredWrong ? '通过' : '不符'}`);
  report.scenarios.anchor = { anchoredCorrect, anchoredWrong, textA, textB };

  // 直接给引擎塞一条，再验证 findDuplicate 用的是条目时间
  probeEngine.state.items.push({ nt: na, ts: now - 40 * 60_000 });
  const hit = probeEngine.findDuplicate(nb, now - 32 * 60_000);
  console.log(`findDuplicate(条目时间=32分钟前) -> ${hit ? '命中' : '未命中'}`);
  const miss = probeEngine.findDuplicate(nb, now - 5 * 60_000);
  console.log(`findDuplicate(条目时间=5分钟前，相隔35分钟) -> ${miss ? '命中（不该）' : '未命中（正确，超窗）'}`);
  report.scenarios.anchor.findDuplicateHit = Boolean(hit);
  report.scenarios.anchor.findDuplicateMiss = Boolean(miss);

  fs.mkdirSync(shotsDir, { recursive: true });
  const out = path.join(shotsDir, 'probe-feed.json');
  fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n报告已写入 ${out}`);
}

main().catch((err) => {
  console.error('探针失败：', err);
  process.exitCode = 1;
});
