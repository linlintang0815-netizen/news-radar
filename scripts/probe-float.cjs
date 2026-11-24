'use strict';

/**
 * 浮窗对齐 StockWidget 的实机探针（自检用，不新增依赖）。
 *
 * 用法：
 *   node scripts/probe-float.cjs --scenario default [--port 9333]
 *   node scripts/probe-float.cjs --scenario wide    [--port 9333]
 *
 * 行为：写一份隔离的 NR_CONFIG_PATH（_shots/float/config-<scenario>.json，不碰用户配置），
 *       启动 electron 并开 CDP，按场景点表头 / 翻页 / 切自动翻页，逐屏保存
 *       PNG + __nrFloatSnapshot() 的结构化 JSON。
 *
 * 注意：单实例锁会拦截第二个 electron，跑之前请先杀掉已有 electron 进程。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const scenario = arg('--scenario', 'default');
const port = Number(arg('--port', 9333));
const outDir = path.join(ROOT, '_shots', 'float');
fs.mkdirSync(outDir, { recursive: true });

/** 覆盖：指数 / A股 / 港 / 美 / 基金，足够验证 '-'、缩写与排序沉底。 */
const CODES = [
  'sh000001', // 上证指数（指）
  'sz399001', // 深证成指（指）
  'bj899050', // 北证50（指）
  'sh600519', // 贵州茅台
  'sz300750', // 宁德时代
  'sh600000', // 浦发银行
  'sz000001', // 平安银行
  'hk00700', // 腾讯控股
  'usaapl', // 苹果
  'sh510300', // 沪深300ETF（基）
  'sh601398', // 工商银行
  'sz000002', // 万科A
];

const SCENARIOS = {
  default: {
    columns: ['name', 'price', 'changePct'],
    floatMaxRows: 3,
    floatPaging: 'manual',
    floatPageInterval: 5,
  },
  wide: {
    columns: [
      'name',
      'price',
      'change',
      'changePct',
      'b1s1',
      'commi',
      'volume',
      'amount',
      'average',
      'volumeRatio',
    ],
    floatMaxRows: 3,
    floatPaging: 'manual',
    floatPageInterval: 5,
  },
};

if (!SCENARIOS[scenario]) {
  console.error(`未知场景：${scenario}（可用：${Object.keys(SCENARIOS).join(' / ')}）`);
  process.exit(2);
}

const configPath = path.join(outDir, `config-${scenario}.json`);
const config = Object.assign(
  {
    version: 5,
    codes: CODES,
    bounds: null,
    refreshMs: 3000,
    hidden: false,
    clickThrough: false,
    startOnBoot: false,
    opacity: 0.9,
    panelBg: { r: 0, g: 0, b: 0, a: 191 },
    unicolor: false,
    grid: false,
    marketTag: false,
    fontSize: 11,
    sortKey: null,
    sortDescending: true,
  },
  SCENARIOS[scenario],
);
fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
console.log(`[probe] config -> ${configPath}`);

const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!fs.existsSync(electronBin)) {
  console.error('找不到 electron：', electronBin);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let child = null;
let ws = null;
let msgId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error('evaluate 异常：' + JSON.stringify(result.exceptionDetails));
  }
  return result.result ? result.result.value : undefined;
}

async function waitFor(expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let ok = false;
    try {
      ok = await evaluate(expression);
    } catch (_) {
      /* 页面还没准备好，继续等 */
    }
    if (ok) return true;
    await sleep(200);
  }
  throw new Error(`等待超时：${label}`);
}

async function shot(name) {
  const result = await send('Page.captureScreenshot', { format: 'png' });
  const png = path.join(outDir, `${name}.png`);
  fs.writeFileSync(png, Buffer.from(result.data, 'base64'));
  const snapshot = await evaluate('window.__nrFloatSnapshot()');
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(
    `[shot] ${name}.png rows=${snapshot.rows.length} ` +
      `page=${snapshot.page.index + 1}/${snapshot.page.count} ` +
      `size=${snapshot.size.width}x${snapshot.size.height}`,
  );
  return snapshot;
}

async function click(selector) {
  const ok = await evaluate(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
  );
  if (!ok) throw new Error('点击失败，元素不存在：' + selector);
}

async function connect() {
  const deadline = Date.now() + 25000;
  let page = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        page = targets.find((t) => t.type === 'page' && /\/index\.html/i.test(t.url || ''));
        if (page) break;
      }
    } catch (_) {
      /* electron 还在起 */
    }
    await sleep(300);
  }
  if (!page) throw new Error('CDP 里找不到 index.html 页面（electron 是否被单实例锁拦了？）');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onclose = () => console.error('[probe] WS 连接已关闭');
  ws.onerror = (err) => console.error('[probe] WS 错误', err && err.message);
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  await send('Runtime.enable');
  await send('Page.enable');
}

function stop() {
  if (ws) {
    try {
      ws.close();
    } catch (_) {
      /* ignore */
    }
    ws = null;
  }
  if (child && child.pid) {
    try {
      child.kill();
    } catch (_) {
      /* ignore */
    }
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
    } catch (_) {
      /* ignore */
    }
  }
}

async function runDefault() {
  await waitFor('window.nrDesktop && document.querySelectorAll("#rows tr").length > 0', 25000, '首屏行');
  await sleep(900);
  await shot('a-default');

  await click('th[data-metric="changePct"]');
  await waitFor('window.__nrFloatSnapshot().sort.key === "changePct"', 8000, '按涨幅排序');
  await sleep(500);
  await shot('b-sort-changePct-desc');

  const before = await evaluate('window.__nrFloatSnapshot().page.index');
  await click('#page-next');
  await waitFor(`window.__nrFloatSnapshot().page.index === ${before + 1}`, 8000, '翻到第 2 页');
  await sleep(500);
  await shot('d-page2');

  console.log('[step] 切自动翻页');
  await evaluate('window.nrDesktop.setConfig({ floatPaging: "auto", floatPageInterval: 2 })');
  console.log('[step] setConfig 返回');
  await waitFor(
    'window.__nrFloatSnapshot().config.floatPaging === "auto"',
    8000,
    '切自动翻页',
  );
  const at = await evaluate('window.__nrFloatSnapshot().page.index');
  console.log('[step] auto 起始页', at);
  await waitFor(`window.__nrFloatSnapshot().page.index !== ${at}`, 10000, '自动翻页前进');
  console.log('[step] 自动翻页已前进');
  await sleep(400);
  await shot('e-auto-advance');
}

async function runWide() {
  await waitFor('window.nrDesktop && document.querySelectorAll("#rows tr").length > 0', 25000, '首屏行');
  await sleep(900);
  await shot('f-wide-columns');

  await click('th[data-metric="amount"]');
  await waitFor('window.__nrFloatSnapshot().sort.key === "amount"', 8000, '按成交额排序');
  await sleep(500);
  await shot('g-wide-sort-amount');

  await click('th[data-metric="average"]');
  await waitFor('window.__nrFloatSnapshot().sort.key === "average"', 8000, '按均值排序');
  await sleep(500);
  await shot('h-wide-sort-average');

  await click('th[data-metric="commi"]');
  await waitFor('window.__nrFloatSnapshot().sort.key === "commi"', 8000, '按委比排序（指数沉底）');
  await sleep(500);
  await shot('i-wide-sort-commi-index-sink');
  const order = await evaluate('window.__nrFloatOrder()');
  fs.writeFileSync(
    path.join(outDir, 'i-wide-sort-commi-order.json'),
    JSON.stringify(order, null, 2),
    'utf8',
  );
  console.log('[order]', order.map((item) => `${item.index}:${item.key}=${item.value}`).join(' '));

  // 翻到最后一页，确认缺失值（指数无委比）确实沉底而不是被排到前面
  for (let step = 0; step < 5; step += 1) {
    const page = await evaluate('window.__nrFloatSnapshot().page');
    if (page.index >= page.count - 1) break;
    await click('#page-next');
    await sleep(500);
  }
  await sleep(400);
  await shot('j-wide-sort-commi-last-page');
}

(async () => {
  const watchdog = setTimeout(() => {
    console.error('[probe] watchdog 90s 触发');
    stop();
    process.exit(3);
  }, 90000);
  watchdog.unref && watchdog.unref();

  const env = Object.assign({}, process.env, {
    NR_CONFIG_PATH: configPath,
    ELECTRON_ENABLE_LOGGING: '0',
  });
  child = spawn(electronBin, [ROOT, `--remote-debugging-port=${port}`], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[electron] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[electron] ${d}`));

  try {
    await connect();
    if (scenario === 'default') await runDefault();
    else await runWide();
    console.log('[probe] 完成');
  } catch (err) {
    console.error('[probe] 失败：', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    stop();
  }
})();
