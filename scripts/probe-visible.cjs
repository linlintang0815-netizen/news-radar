'use strict';

/**
 * 浮窗「逐只显示/隐藏」实机探针（自检用，不新增依赖）。
 *
 * 用法：
 *   node scripts/probe-visible.cjs [--port 9334]
 *
 * 行为：
 *   1. 以本机真实配置（%APPDATA%/news-radar-desktop/config.json）的自选为基础，
 *      复制到隔离的 _shots/float/config-visible.json（不碰用户配置）；
 *   2. 启动 electron + CDP，先验证「缺省 visibleCodes=null = 全部可见」；
 *   3. 打开管理窗口，真的去点行首复选框 / 全选 / 全不选 / 搜索添加 / 删除，
 *      每步都回读浮窗的 __nrFloatSnapshot() 断言立即生效；
 *   4. 保存每个阶段的 PNG + JSON 证据到 _shots/float/。
 *
 * 注意：单实例锁会拦截第二个 electron，跑之前请先杀掉已有 electron 进程。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const port = Number(arg('--port', 9334));
const outDir = path.join(ROOT, '_shots', 'float');
fs.mkdirSync(outDir, { recursive: true });

/** 兜底自选（拿不到本机配置时用），足够验证分页与显隐。 */
const FALLBACK_CODES = [
  'sh000001',
  'sz399001',
  'bj899050',
  'sh600519',
  'sz300750',
  'sh600000',
  'sz000001',
  'hk00700',
  'usaapl',
  'sh510300',
  'sh601398',
  'sz000002',
];

/* ---------------------------------------------------------------- 配置来源 */
function sourceConfigPath() {
  return (
    process.env.NR_PROBE_SOURCE_CONFIG ||
    path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'news-radar-desktop',
      'config.json',
    )
  );
}

function buildProbeConfig() {
  const srcPath = sourceConfigPath();
  let codes = FALLBACK_CODES.slice();
  let picked = {
    columns: ['name', 'price', 'changePct'],
    floatMaxRows: 3,
    floatPaging: 'manual',
    floatPageInterval: 5,
    fontSize: 11,
  };
  let fromReal = false;
  try {
    const raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    if (Array.isArray(raw.codes) && raw.codes.length) {
      const seen = new Set();
      codes = [];
      for (const item of raw.codes) {
        const key = String(item || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        codes.push(key);
      }
      for (const key of Object.keys(picked)) {
        if (raw[key] !== undefined) picked[key] = raw[key];
      }
      fromReal = true;
    }
  } catch (_) {
    /* 没有本机配置就用兜底列表 */
  }
  const config = Object.assign(
    {
      version: 6,
      // 刻意不写 visibleCodes：验证「缺省 = 全部可见」这条兼容语义
      codes,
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
      sortKey: null,
      sortDescending: true,
    },
    picked,
  );
  const file = path.join(outDir, 'config-visible.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  console.log(`[probe] config -> ${file}（来自${fromReal ? '本机真实配置' : '兜底列表'}，${codes.length} 只）`);
  return { config, file, fromReal };
}

/* ---------------------------------------------------------------- CDP 客户端 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list ${res.status}`);
  return res.json();
}

class Page {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.msgId = 0;
    this.pending = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = resolve;
      this.ws.onerror = (err) => reject(new Error('WS error: ' + (err && err.message)));
      this.ws.onclose = () => console.error('[probe] WS 连接已关闭');
      this.ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: ok, reject: bad } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) bad(new Error(JSON.stringify(msg.error)));
          else ok(msg.result);
        }
      };
    }).then(async () => {
      await this.send('Runtime.enable');
      await this.send('Page.enable');
      return this;
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.msgId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error('evaluate 异常：' + JSON.stringify(result.exceptionDetails));
    }
    return result.result ? result.result.value : undefined;
  }

  async waitFor(expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(expression);
      } catch (err) {
        last = undefined;
      }
      if (last) return last;
      await sleep(200);
    }
    throw new Error(`等待超时：${label}（最后值 ${JSON.stringify(last)}）`);
  }

  async shot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    const png = path.join(outDir, `${name}.png`);
    fs.writeFileSync(png, Buffer.from(result.data, 'base64'));
    let snapshot = null;
    try {
      snapshot = await this.evaluate('window.__nrFloatSnapshot ? window.__nrFloatSnapshot() : null');
    } catch (_) {
      /* 非浮窗页面 */
    }
    if (snapshot) {
      fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(snapshot, null, 2), 'utf8');
    }
    return { png, snapshot };
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {
        /* ignore */
      }
      this.ws = null;
    }
  }
}

async function connectPage(pattern, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let url = null;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets();
      const hit = targets.find((t) => t.type === 'page' && pattern.test(t.url || ''));
      if (hit) {
        url = hit.webSocketDebuggerUrl;
        break;
      }
    } catch (_) {
      /* electron 还在起 */
    }
    await sleep(300);
  }
  if (!url) throw new Error(`CDP 里找不到匹配 ${pattern} 的页面`);
  return new Page(url).connect();
}

/* ---------------------------------------------------------------- 主流程 */
const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!fs.existsSync(electronBin)) {
  console.error('找不到 electron：', electronBin);
  process.exit(1);
}

const evidence = [];
let topRects = null;
function record(name, pass, detail) {
  evidence.push({ name, pass: Boolean(pass), detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} :: ${detail}`);
}

function stopChild(child) {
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
  // 打包后进程名是 news-radar-desktop，而不是 electron：兜底清掉残留实例，避免下次单实例锁拦截。
  for (const image of ['electron.exe', 'news-radar-desktop.exe']) {
    try {
      spawnSync('taskkill', ['/F', '/IM', image], { stdio: 'ignore' });
    } catch (_) {
      /* ignore */
    }
  }
}

(async () => {
  const watchdog = setTimeout(() => {
    console.error('[probe] watchdog 240s 触发');
    process.exit(3);
  }, 240000);
  watchdog.unref && watchdog.unref();

  const { config, fromReal } = buildProbeConfig();
  const N = config.codes.length;
  const limit = config.floatMaxRows || 3;

  const env = Object.assign({}, process.env, {
    NR_CONFIG_PATH: path.join(outDir, 'config-visible.json'),
    ELECTRON_ENABLE_LOGGING: '0',
  });
  const child = spawn(electronBin, [ROOT, `--remote-debugging-port=${port}`], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[electron] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[electron] ${d}`));

  let widget = null;
  let manage = null;
  try {
    widget = await connectPage(/\/index\.html/i);
    await widget.waitFor(
      'window.nrDesktop && document.querySelectorAll("#rows tr").length > 0',
      40000,
      '浮窗首屏行',
    );
    await sleep(900);

    /* ---- 1. 缺省（无 visibleCodes）= 全部可见 ---- */
    const base = await widget.evaluate('window.__nrFloatSnapshot()');
    const baseMeta = await widget.evaluate('document.getElementById("meta").textContent');
    record(
      'baseline-all-visible',
      base.visible.mode === 'all' && base.visible.total === N && base.rows.length === limit,
      `codes=${N} mode=${base.visible.mode} visible=${base.visible.total} rows=${base.rows.length} ` +
        `pages=${base.page.count} meta="${baseMeta}"`,
    );
    await widget.shot('v1-baseline-all-visible');

    /* 顶栏按钮：不 hover 也要可见可点 */
    const barStyle = await widget.evaluate(`(() => {
      const cs = (id) => { const s = getComputedStyle(document.getElementById(id)); return { opacity: s.opacity, pointerEvents: s.pointerEvents }; };
      return { add: cs('btn-add'), hide: cs('btn-hide'), ct: cs('btn-clickthrough'),
               meta: getComputedStyle(document.querySelector('#bar .meta')).opacity };
    })()`);
    const rects = await widget.evaluate(`(() => {
      const r = (id) => {
        const b = document.getElementById(id).getBoundingClientRect();
        return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
      };
      return { dpr: window.devicePixelRatio || 1,
               add: r('btn-add'), hide: r('btn-hide'), ct: r('btn-clickthrough'),
               bar: (() => { const b = document.getElementById('bar').getBoundingClientRect();
                              return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; })() };
    })()`);
    record(
      'topbar-discoverable',
      Number(barStyle.add.opacity) > 0.2 &&
        barStyle.add.pointerEvents === 'auto' &&
        barStyle.hide.pointerEvents === 'auto' &&
        Number(barStyle.meta) > 0.2,
      `＋ opacity=${barStyle.add.opacity} pe=${barStyle.add.pointerEvents}; ` +
        `— pe=${barStyle.hide.pointerEvents}; meta opacity=${barStyle.meta}; ` +
        `rects(dpr=${rects.dpr}) add=${JSON.stringify(rects.add)} hide=${JSON.stringify(rects.hide)}`,
    );
    topRects = rects;

    /* ---- 2. 打开管理窗口，点行首复选框 ---- */
    await widget.evaluate('window.nrDesktop.openManage()');
    manage = await connectPage(/\/manage\.html/i, 30000);
    await sleep(1200);
    await manage.waitFor(
      'document.querySelectorAll("#watchList .item .watch-vis").length > 0',
      30000,
      '管理窗口自选行',
    );
    const mBase = await manage.evaluate(`(() => ({
      boxes: document.querySelectorAll('#watchList .item .watch-vis').length,
      checked: document.querySelectorAll('#watchList .item .watch-vis:checked').length,
      count: document.getElementById('watchCount').textContent,
    }))()`);
    record(
      'manage-baseline',
      mBase.boxes === N && mBase.checked === N,
      `复选框=${mBase.boxes} 已勾选=${mBase.checked} 计数="${mBase.count}"`,
    );

    // 取消勾选第一只（真实点击路径）
    await manage.evaluate(
      `(() => { const b = document.querySelector('#watchList .item .watch-vis'); b.click(); return true; })()`,
    );
    await manage.waitFor(
      `document.querySelectorAll('#watchList .item .watch-vis:checked').length === ${N - 1}`,
      8000,
      '管理窗口取消第一只',
    );
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === ${N - 1}`,
      8000,
      '浮窗跟随取消勾选',
    );
    const afterUncheckWidget = await widget.evaluate('window.__nrFloatSnapshot()');
    const uncheckMeta = await widget.evaluate('document.getElementById("meta").textContent');
    record(
      'uncheck-one-live',
      afterUncheckWidget.visible.total === N - 1 &&
        Math.ceil((N - 1) / limit) === afterUncheckWidget.page.count,
      `visible ${N}->${afterUncheckWidget.visible.total} pages=${afterUncheckWidget.page.count} ` +
        `(期望 ${Math.ceil((N - 1) / limit)}) meta="${uncheckMeta}"`,
    );
    await widget.shot('v2-uncheck-one');
    await manage.shot('v2-manage-uncheck-one');

    // 再点回来
    await manage.evaluate(
      `(() => { const b = document.querySelector('#watchList .item .watch-vis'); b.click(); return true; })()`,
    );
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === ${N}`,
      8000,
      '浮窗跟随重新勾选',
    );
    record('recheck-one-live', true, `visible 回到 ${N}`);

    /* ---- 3. 搜索并添加一只新票：默认勾选、立刻进浮窗 ---- */
    const ADD_KEY = 'sh600000';
    const searchTotal = await manage.evaluate(`(async () => {
      const n = await window.__nrCaptureSearch('600000');
      return n;
    })()`);
    await sleep(700);
    const addClicked = await manage.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('#resultList .item'));
      const hit = items.find((el) => el.dataset.key === ${JSON.stringify(ADD_KEY)});
      if (!hit) return 'no-result';
      const btn = hit.querySelector('button.del');
      if (!btn) return 'no-button';
      btn.click();
      return 'clicked';
    })()`);
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === ${N + 1}`,
      8000,
      '新加默认显示',
    );
    await manage.waitFor(
      `document.querySelectorAll('#watchList .item').length === ${N + 1}`,
      8000,
      '管理列表出现新行',
    );
    const newRow = await manage.evaluate(`(() => {
      const el = document.querySelector('#watchList .item[data-key="${ADD_KEY}"]');
      if (!el) return null;
      const box = el.querySelector('.watch-vis');
      return { checked: box ? box.checked : null,
               count: document.getElementById('watchCount').textContent };
    })()`);
    record(
      'add-code-default-visible',
      addClicked === 'clicked' &&
        newRow &&
        newRow.checked === true &&
        searchTotal > 0,
      `搜索命中=${searchTotal} 点击=${addClicked} 新行勾选=${newRow && newRow.checked} ` +
        `计数="${newRow && newRow.count}"`,
    );
    await widget.shot('v3-added-visible');

    /* ---- 4. 删除新票：可见记录同步清理 ---- */
    await manage.evaluate(`(() => {
      const el = document.querySelector('#watchList .item[data-key="${ADD_KEY}"]');
      el.querySelector('button.del').click();
      return true;
    })()`);
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === ${N}`,
      8000,
      '删除后浮窗回落',
    );
    const afterRemove = await widget.evaluate('window.__nrFloatSnapshot()');
    record(
      'remove-cleans-visible',
      afterRemove.visible.total === N &&
        !(afterRemove.config.visibleCodes || []).includes(ADD_KEY),
      `visible=${afterRemove.visible.total} visibleCodes 含 ${ADD_KEY}=` +
        `${(afterRemove.config.visibleCodes || []).includes(ADD_KEY)}`,
    );

    /* ---- 5. 全不选：空态文案 + ＋ 仍可点 ---- */
    await manage.evaluate(
      `(() => { document.getElementById('watch-none').click(); return true; })()`,
    );
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === 0`,
      8000,
      '全不选',
    );
    const emptyState = await widget.evaluate('window.__nrFloatSnapshot()');
    await sleep(600);
    const emptyText = await widget.evaluate('document.getElementById("empty-line").textContent');
    const addStyle = await widget.evaluate(`(() => {
      const el = document.getElementById('btn-add');
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { opacity: s.opacity, pointerEvents: s.pointerEvents,
               display: getComputedStyle(el.parentElement.parentElement).display,
               w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    // 「可点」用命中测试证明：元素中心命中的必须是按钮本身（或其子节点），
    // 而不是被透明容器/父层挡住 —— 比直接 .click() 更能说明 pointer-events 生效。
    const plusWorks = await widget.evaluate(`(() => {
      const el = document.getElementById('btn-add');
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)));
    })()`);
    await sleep(800);
    record(
      'none-selected-empty-state',
      emptyState.visible.total === 0 &&
        emptyText.includes('没在显示任何自选') &&
        addStyle.pointerEvents === 'auto' &&
        Number(addStyle.opacity) > 0.2 &&
        plusWorks,
      `emptyLine="${emptyText}" ＋ opacity=${addStyle.opacity} pe=${addStyle.pointerEvents} ` +
        `w=${addStyle.w} h=${addStyle.h}`,
    );
    await widget.shot('v4-none-selected-empty');

    /* ---- 6. 全选：恢复全部可见 ---- */
    await manage.evaluate(
      `(() => { document.getElementById('watch-all').click(); return true; })()`,
    );
    await widget.waitFor(
      `window.__nrFloatSnapshot().visible.total === ${N}`,
      8000,
      '全选恢复',
    );
    const restored = await widget.evaluate('window.__nrFloatSnapshot()');
    const restoreMeta = await widget.evaluate('document.getElementById("meta").textContent');
    record(
      'select-all-restores',
      restored.visible.mode === 'all' &&
        restored.visible.total === N &&
        restored.page.count === Math.ceil(N / limit),
      `mode=${restored.visible.mode} visible=${restored.visible.total} pages=${restored.page.count} ` +
        `meta="${restoreMeta}"`,
    );
    await widget.shot('v5-select-all-restored');

    /* ---- 7. 配置落盘内容 ---- */
    const savedConfig = JSON.parse(
      fs.readFileSync(path.join(outDir, 'config-visible.json'), 'utf8'),
    );
    record(
      'config-persisted',
      savedConfig.version === 6 && savedConfig.visibleCodes === null,
      `version=${savedConfig.version} visibleCodes=${JSON.stringify(savedConfig.visibleCodes)} ` +
        `codes=${savedConfig.codes.length}`,
    );

    fs.writeFileSync(
      path.join(outDir, 'visible-report.json'),
      JSON.stringify({ fromReal, codes: N, limit, topRects, evidence }, null, 2),
      'utf8',
    );
    const failed = evidence.filter((item) => !item.pass);
    console.log(`[probe] 完成：${evidence.length - failed.length}/${evidence.length} 通过`);
    if (failed.length) process.exitCode = 1;
  } catch (err) {
    console.error('[probe] 失败：', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (widget) widget.close();
    if (manage) manage.close();
    stopChild(child);
  }
})();
