'use strict';

/**
 * 选股王桌面版 —— 主进程
 *
 * 职责：单实例锁 / 托盘 / 全局快捷键 / 开机自启 / 置顶透明浮窗 / 窗口位置持久化 /
 *       行情刷新循环 / 代码表与自选的 IPC / 任务栏行情条（第二个窗口）。
 *
 * 数据源全部直连（腾讯 qt.gtimg.cn，备用新浪 hq.sinajs.cn），不经过任何自建服务器。
 *
 * 透明度：整窗 win.setOpacity(config.opacity)，只作用于浮窗。
 *         任务栏行情条保持不透明（贴在任务栏上，必须可读）。
 */

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
} = require('electron');
const path = require('path');
const fs = require('fs');

/**
 * 端侧密钥：从 userData/secrets.json 读取（该文件不入库），缺省回退环境变量。
 * 目前只有腾讯 A4/A5（板块字典 + 成分股）需要 token，缺了会整体降级。
 */
(function loadSecrets() {
  const candidates = [
    path.join(app.getPath('userData'), 'secrets.json'),
    path.join(__dirname, '..', 'secrets.json'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const key of ['TENCENT_WESK_TOKEN', 'TENCENT_WESK_DEV_ID']) {
        const value = raw[key];
        if (value && !process.env[key]) process.env[key] = String(value);
      }
      console.log(`[secrets] 已加载 ${p}`);
      return;
    } catch (e) {
      console.warn(`[secrets] 读取 ${p} 失败：${e && e.message ? e.message : e}`);
    }
  }
})();

const configStore = require('./main/config-store');
const codetable = require('./main/codetable');
const quotes = require('./main/quotes');
const taskbar = require('./main/taskbar');
const feed = require('./main/feed');
const feedWindow = require('./main/feed-window');
const sectorCache = require('./main/sector-cache');
const sectorNet = require('./main/sector-net');
const sectorThs = require('./main/sector-ths');
const sectorSources = require('./main/sector-sources');
const sectorEngine = require('./main/sector-engine');
const sectorWindow = require('./main/sector-window');
const themeRank = require('./main/theme-rank');
const hotpoolEngine = require('./main/hotpool-engine');
const hotpoolWindow = require('./main/hotpool-window');
const ai = require('./main/ai');
const aiContext = require('./main/ai-context');
const aiWindow = require('./main/ai-window');

const APP_TITLE = '选股王桌面版';
const APP_USER_MODEL_ID = 'com.newsradar.desktop';
const HOTKEY_TOGGLE = 'Control+Alt+F';
const HOTKEY_CLICKTHROUGH = 'Control+Alt+C';

/*
 * 宽度目标来自 `_spec/ui-align-stockwidget.md` 第 7 节：
 * 用户明确反馈「UI 太大了」，实测旧版 451/456px 对 3 列过宽
 * （StockWidget 实机整窗只有 271px）。基准 280px（3 列），每多一列 +80px，最小 240px。
 */
const WIDGET_BASE_WIDTH = 280;
const WIDGET_COL_WIDTH = 80;
const WIDGET_MIN_WIDTH = 240;
const WIDGET_DEFAULT_HEIGHT = 360;
/* 内容驱动高度的下限：5 只票实测 116px，下限必须低于它，否则窗口被撑高。 */
const WIDGET_MIN_HEIGHT = 80;
const WIDGET_MAX_HEIGHT = 720;
/* 浮窗高度上限 = 屏幕可用高 × 0.6（用户要求：104 只不得占满屏，超出内部滚动）。 */
const WIDGET_MAX_HEIGHT_RATIO = 0.6;

/** 透明度档位（0.2–1.0）。50% 以下会明显影响可读性，所以最低给到 50%。 */
const OPACITY_CHOICES = [1, 0.94, 0.9, 0.8, 0.7, 0.5];

const TASKBAR_EDGE_LABELS = {
  auto: '自动（按任务栏位置）',
  top: '上',
  bottom: '下',
  left: '左',
  right: '右',
};

const PRELOAD = path.join(__dirname, 'preload.js');
const RENDERER_DIR = path.join(__dirname, 'renderer');

const TASKBAR_DEPS = {
  preloadPath: PRELOAD,
  rendererDir: RENDERER_DIR,
  push: () => pushToTaskbar(),
};

let config = null;
let widget = null;
let manageWindow = null;
let tray = null;
let refreshTimer = null;
let refreshing = false;
let clickThrough = false;
let alwaysOnTop = true;
let lastPayload = { quotes: [], error: null, at: null, missing: [] };
let lastTaskbarPayload = { quotes: [], error: null, at: null, missing: [] };
let boundsSaveTimer = null;
let feedEngine = null;
let sector = null;
let hotpool = null;
let themeRanker = null;
let aiService = null;
let lastThemePayload = null;
let lastThemeAutoPushAt = 0;
// 每次计算一个代号：渲染层据此丢弃迟到的 progress，避免它盖掉更新的结果。
let themeGen = 0;

// ---------------------------------------------------------------- 单实例锁
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWidget();
  });
  whenReady();
}

function whenReady() {
  app.setAppUserModelId(APP_USER_MODEL_ID);
  // Electron 45 已移除 app.setQuitOnLastWindowClosed()：只要订阅了 window-all-closed，
  // 是否退出就完全由我们决定。这里什么都不做 = 托盘常驻，关窗不退出。
  app.on('window-all-closed', () => {
    /* 托盘常驻：关闭最后一个窗口后进程继续存活 */
  });

  app.whenReady().then(() => {
    config = configStore.load();
    const loaded = codetable.load();
    if (loaded.problems && loaded.problems.length) {
      console.warn('[codetable] 部分代码表加载失败：', loaded.problems);
    }
    console.log(`[codetable] 已加载 ${loaded.count} 条代码`);

    // 端侧快讯引擎：抓公开源 → 去重 → 落盘缓存，全部在主进程完成，不连服务器。
    feedEngine = feed.createFeed({
      cacheDir: app.getPath('userData'),
      logger: feedLogger,
      onPoll: () => pushFeed(),
    });
    feedEngine.start();

    // 端侧板块引擎：A5/A4 落盘字典与成分股，A1/A2 出排行，B3 聚合成分股资金流。
    sector = createSectorEngine();
    sector.start();

    // 端侧题材排行数据层：自身不抓数据，boardPct 从板块引擎的 ranks/tabs 注入。
    themeRanker = themeRank.createThemeRanker({
      cacheDir: app.getPath('userData'),
      logger: themeLogger,
      boardPctOf: (boardId) => boardPctFromSector(boardId),
      findBoardByName: (name) => findBoardFromSector(name),
    });

    // 端侧热点池引擎：龙虎榜 → 热点池 → 情绪温度计（单飞 / 时段门控 / 数据层落盘）。
    hotpool = createHotpoolEngine();
    hotpool.start();

    // AI 汇总：只读上面几份现成快照，不自己抓数据、不连自建服务器。
    // API Key 只在 secrets.json 里由 ai.js 读取，不进 config、不进 IPC 返回值。
    aiService = ai.createAi({
      cacheDir: app.getPath('userData'),
      logger: aiLogger,
      getConfig: () => config,
      getSnapshot: buildAiSnapshot,
      isValidCode: isValidAiCode,
      onProgress: (stage) => aiWindow.push({ type: 'progress', stage }),
    });

    createWidget();
    createTray();
    registerHotkeys();
    applyStartOnBoot();

    clickThrough = Boolean(config.clickThrough);
    alwaysOnTop = true;
    applyClickThrough();
    applyOpacity();
    if (config.hidden) widget.hide();
    else widget.show();

    applyTaskbar();

    startRefresh();

    // 任务栏条需要跟随显示器变化（拔插显示器、改分辨率、任务栏换边）
    for (const evt of ['display-added', 'display-removed', 'display-metrics-changed']) {
      screen.on(evt, () => {
        if (config && config.taskbar && config.taskbar.enabled) {
          taskbar.reposition(config);
          pushToTaskbar();
        }
      });
    }

    if (process.env.NR_CAPTURE === '1') {
      // 交付验证：NR_CAPTURE_HOTPOOL=<tab,...> 时只截热点池窗口，不跑常规截图。
      if (process.env.NR_CAPTURE_HOTPOOL) {
        require('./main/hotpool-shot')
          .run({
            app,
            openHotpool: (tab) => openHotpool(tab),
            getHotpoolWindow: () => hotpoolWindow.getWindow(),
            hasHotpoolData: () => (hotpool ? hotpool.hasData() : false),
          })
          .then(() => app.quit())
          .catch((err) => {
            console.error('[hotpool-shot]', err);
            app.quit();
          });
      } else {
        const capture = require('./main/capture');
        capture.run({
          app,
          getWidget: () => widget,
          getManage: () => manageWindow,
          getTaskbar: () => taskbar.getWindow(),
          getConfig: () => config,
          setConfig: (patch) => {
            config = configStore.patch(config, patch);
            onConfigChanged(patch);
            pushConfig();
            return config;
          },
          openManage: () => openManage(true),
          showWidget: () => showWidget(),
          hideWidget: () => hideWidget(),
          setClickThrough: (v) => setClickThrough(v),
          refreshNow: () => refreshNow(),
          pushQuotes: () => pushQuotes(),
          taskbarExpected: () => taskbar.expectedBounds(config),
          taskbarDescribe: () => taskbar.describe(config),
          codetable,
          quotes,
        });
      }
    }
  });

  app.on('before-quit', () => {
    saveBounds();
    if (feedEngine) {
      feedEngine.stop();
      feedEngine.save();
    }
    if (sector) sector.stop();
    if (hotpool) hotpool.stop();
    if (aiService) aiService.cancel();
  });
}

// ---------------------------------------------------------------- 浮窗
function resolveBounds() {
  const fallback = { x: null, y: null };
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  // 宽度由列数决定，不再沿用历史保存值：旧版按 440/456px 存的 bounds 对 3 列明显过宽。
  const cols = Array.isArray(config.columns) && config.columns.length ? config.columns.length : 3;
  const width = Math.max(WIDGET_MIN_WIDTH, WIDGET_BASE_WIDTH + WIDGET_COL_WIDTH * (cols - 3));
  const height = config.bounds && config.bounds.height ? config.bounds.height : WIDGET_DEFAULT_HEIGHT;
  const x = config.bounds && Number.isFinite(config.bounds.x) ? config.bounds.x : area.x + area.width - width - 24;
  const y = config.bounds && Number.isFinite(config.bounds.y) ? config.bounds.y : area.y + 24;
  return { x, y, width, height, area, fallback };
}

function createWidget() {
  const b = resolveBounds();
  widget = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: WIDGET_MIN_WIDTH,
    minHeight: WIDGET_MIN_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    // Windows 在 roundedCorners:false + transparent 时会自己补一圈直角边框，
    // 再叠 CSS 圆角会出现「双重边框 / 白边」，所以这里保持 false，圆角交给 CSS。
    roundedCorners: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  widget.setAlwaysOnTop(true, 'screen-saver');
  widget.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  widget.loadFile(path.join(RENDERER_DIR, 'index.html'));

  widget.on('move', scheduleBoundsSave);
  widget.on('closed', () => {
    widget = null;
  });
  widget.webContents.on('did-finish-load', () => {
    pushConfig();
    pushQuotes();
  });
}

function getWidget() {
  return widget && !widget.isDestroyed() ? widget : null;
}

/** 透明度：整窗 setOpacity。范围 0.2–1，落在 config.opacity 上。 */
function applyOpacity() {
  const win = getWidget();
  if (!win) return;
  const value = Number(config && config.opacity);
  const opacity = Number.isFinite(value) ? Math.min(1, Math.max(0.2, value)) : 0.94;
  try {
    win.setOpacity(opacity);
  } catch (err) {
    console.warn('[opacity] setOpacity 失败：', err);
  }
}

function showWidget() {
  const win = getWidget();
  if (!win) return;
  if (win.isVisible()) {
    win.hide();
    config = configStore.patch(config, { hidden: true });
    pushConfig();
    return;
  }
  win.show();
  win.focus();
  config = configStore.patch(config, { hidden: false });
  pushConfig();
  refreshNow();
}

function hideWidget() {
  const win = getWidget();
  if (!win) return;
  win.hide();
  config = configStore.patch(config, { hidden: true });
  pushConfig();
}

function setAlwaysOnTop(value) {
  alwaysOnTop = Boolean(value);
  const win = getWidget();
  if (!win) return;
  win.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'screen-saver' : 'normal');
  rebuildTrayMenu();
}

/** 按配置应用鼠标穿透状态（启动时调用） */
function applyClickThrough() {
  const win = getWidget();
  if (!win) return;
  if (clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
}

/** 鼠标穿透。穿透时窗口无法被点击，只能从托盘菜单或 Ctrl+Alt+C 退出。 */
function setClickThrough(value) {
  clickThrough = Boolean(value);
  const win = getWidget();
  if (win) {
    if (clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
  }
  config = configStore.patch(config, { clickThrough });
  rebuildTrayMenu();
  pushConfig();
}

// ---------------------------------------------------------------- 任务栏行情条
function applyTaskbar() {
  const tb = (config && config.taskbar) || {};
  if (!tb.enabled) {
    taskbar.destroy();
    return;
  }
  if (!taskbar.getWindow()) taskbar.create(TASKBAR_DEPS, config);
  else taskbar.reposition(config);
  pushToTaskbar();
}

function pushToTaskbar() {
  const win = taskbar.getWindow();
  if (!win || win.isDestroyed()) return;
  win.webContents.send('taskbar', {
    config,
    edge: taskbar.currentEdge(),
    quotes: lastTaskbarPayload.quotes || [],
    at: lastTaskbarPayload.at,
    error: lastTaskbarPayload.error,
    missing: lastTaskbarPayload.missing || [],
  });
}

// ---------------------------------------------------------------- 托盘
function createTray() {
  const iconPath = path.join(__dirname, '..', 'build', 'tray.ico');
  let image;
  try {
    image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) image = nativeImage.createEmpty();
  } catch (_) {
    image = nativeImage.createEmpty();
  }
  tray = new Tray(image);
  tray.setToolTip(`${APP_TITLE}（${HOTKEY_TOGGLE} 显示/隐藏，${HOTKEY_CLICKTHROUGH} 鼠标穿透）`);
  rebuildTrayMenu();
  tray.on('click', () => showWidget());
}

function rebuildTrayMenu() {
  if (!tray) return;
  const tb = (config && config.taskbar) || {};
  const opacity = Number(config && config.opacity);
  const menu = Menu.buildFromTemplate([
    { label: `显示 / 隐藏（${HOTKEY_TOGGLE}）`, click: () => showWidget() },
    { label: '快讯…', click: () => openFeed() },
    { label: 'AI 汇总…', click: () => openAi() },
    {
      label: '板块 / 题材',
      submenu: [
        { label: '板块…', click: () => openSector('sector') },
        { label: '题材排行…', click: () => openTheme() },
      ],
    },
    {
      label: '热点池',
      submenu: [
        { label: '热点池…', click: () => openHotpool('pool') },
        { label: '连板梯队…', click: () => openHotpool('ladder') },
        { label: '龙虎榜…', click: () => openHotpool('billboard') },
        { label: '情绪…', click: () => openHotpool('sentiment') },
      ],
    },
    { label: '管理自选…', click: () => openManage() },
    { type: 'separator' },
    {
      label: '鼠标穿透（点击穿到下层窗口）',
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => setClickThrough(item.checked),
    },
    {
      label: '置顶显示',
      type: 'checkbox',
      checked: alwaysOnTop,
      click: (item) => setAlwaysOnTop(item.checked),
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: Boolean(config && config.startOnBoot),
      click: (item) => setStartOnBoot(item.checked),
    },
    {
      label: '透明度',
      submenu: OPACITY_CHOICES.map((value) => ({
        label: `${Math.round(value * 100)}%`,
        type: 'radio',
        checked: Number.isFinite(opacity) && Math.abs(opacity - value) < 0.005,
        click: () => updateConfig({ opacity: value }),
      })),
    },
    { type: 'separator' },
    {
      label: '任务栏行情条',
      type: 'checkbox',
      checked: Boolean(tb.enabled),
      click: (item) => updateConfig({ taskbar: Object.assign({}, tb, { enabled: item.checked }) }),
    },
    {
      label: '贴哪条边',
      submenu: ['auto', 'top', 'bottom', 'left', 'right'].map((edge) => ({
        label: TASKBAR_EDGE_LABELS[edge],
        type: 'radio',
        checked: tb.edge === edge,
        click: () => updateConfig({ taskbar: Object.assign({}, tb, { edge }) }),
      })),
    },
    {
      label: '行情条内容',
      submenu: [
        {
          label: '主要指数',
          type: 'radio',
          checked: tb.source !== 'watch',
          click: () => updateConfig({ taskbar: Object.assign({}, tb, { source: 'index' }) }),
        },
        {
          label: '我的自选',
          type: 'radio',
          checked: tb.source === 'watch',
          click: () => updateConfig({ taskbar: Object.assign({}, tb, { source: 'watch' }) }),
        },
      ],
    },
    {
      label: '行情条条目数',
      submenu: [3, 5, 8, 12].map((n) => ({
        label: `${n} 条`,
        type: 'radio',
        checked: tb.count === n,
        click: () => updateConfig({ taskbar: Object.assign({}, tb, { count: n }) }),
      })),
    },
    {
      label: '行情条横向滚动',
      type: 'checkbox',
      checked: tb.scroll !== false,
      click: (item) => updateConfig({ taskbar: Object.assign({}, tb, { scroll: item.checked }) }),
    },
    { type: 'separator' },
    {
      label: '刷新间隔',
      submenu: [1000, 2000, 3000, 5000].map((ms) => ({
        label: `${ms / 1000} 秒`,
        type: 'radio',
        checked: Boolean(config) && config.refreshMs === ms,
        click: () => updateConfig({ refreshMs: ms }),
      })),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        saveBounds();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

// ---------------------------------------------------------------- 快捷键
function registerHotkeys() {
  const okToggle = globalShortcut.register(HOTKEY_TOGGLE, () => showWidget());
  const okClick = globalShortcut.register(HOTKEY_CLICKTHROUGH, () => setClickThrough(!clickThrough));
  if (!okToggle) console.warn(`[hotkey] 注册失败：${HOTKEY_TOGGLE}`);
  if (!okClick) console.warn(`[hotkey] 注册失败：${HOTKEY_CLICKTHROUGH}`);
}

function hotkeysState() {
  return {
    toggle: HOTKEY_TOGGLE,
    clickThrough: HOTKEY_CLICKTHROUGH,
    toggleRegistered: globalShortcut.isRegistered(HOTKEY_TOGGLE),
    clickThroughRegistered: globalShortcut.isRegistered(HOTKEY_CLICKTHROUGH),
  };
}

// ---------------------------------------------------------------- 开机自启
function applyStartOnBoot() {
  try {
    const settings = { openAtLogin: Boolean(config.startOnBoot), openAsHidden: false };
    // 开发模式下 process.execPath 是 electron.exe，需要显式给出应用目录参数
    settings.path = process.execPath;
    settings.args = [path.join(__dirname, '..')];
    app.setLoginItemSettings(settings);
    return true;
  } catch (err) {
    console.warn('[login-item] 设置失败：', err);
    return false;
  }
}

function setStartOnBoot(value) {
  config = configStore.patch(config, { startOnBoot: Boolean(value) });
  applyStartOnBoot();
  rebuildTrayMenu();
}

// ---------------------------------------------------------------- 配置变更
function updateConfig(patch) {
  config = configStore.patch(config, patch);
  onConfigChanged(patch);
  pushConfig();
  return config;
}

function onConfigChanged(patch) {
  if (!patch || typeof patch !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(patch, 'theme')) applyNativeTheme();
  if (Object.prototype.hasOwnProperty.call(patch, 'refreshMs')) startRefresh();
  if (Object.prototype.hasOwnProperty.call(patch, 'opacity')) {
    applyOpacity();
    rebuildTrayMenu();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'taskbar')) {
    applyTaskbar();
    rebuildTrayMenu();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'ai')) {
    if (aiService) aiService.onConfigChanged();
    aiWindow.push({ type: 'status', status: aiService ? aiService.status() : null });
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'clickThrough')) {
    clickThrough = Boolean(config.clickThrough);
    const win = getWidget();
    if (win) {
      if (clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
      else win.setIgnoreMouseEvents(false);
    }
    rebuildTrayMenu();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'startOnBoot')) {
    applyStartOnBoot();
    rebuildTrayMenu();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'hidden')) {
    if (config.hidden) {
      const win = getWidget();
      if (win) win.hide();
    } else {
      showWidget();
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'columns')) {
    // 运行中改列数：宽度按列数算（与 resolveBounds 同一口径），高度不动。
    const cols = config.columns?.length || 3;
    const width = Math.max(WIDGET_MIN_WIDTH, WIDGET_BASE_WIDTH + WIDGET_COL_WIDTH * (cols - 3));
    const win = getWidget();
    const b = win?.getBounds();
    if (win && b && Math.abs(b.width - width) > 1) {
      win.setBounds({ x: b.x, y: b.y, width, height: b.height });
    }
  }
}

// ---------------------------------------------------------------- 持久化
function saveBounds() {
  const win = getWidget();
  if (!win) return;
  try {
    const bounds = win.getBounds();
    config = configStore.patch(config, { bounds });
  } catch (err) {
    console.warn('[bounds] 保存失败：', err);
  }
}

function scheduleBoundsSave() {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(saveBounds, 350);
}

function applyContentHeight(height) {
  const win = getWidget();
  if (!win) return;
  const next = Math.round(Number(height) || 0);
  if (!Number.isFinite(next) || next <= 0) return;
  const area = screen.getDisplayNearestPoint(win.getBounds()).workArea;
  // 上限取「屏幕可用高 × 0.6」与 WIDGET_MAX_HEIGHT 的较小者：内容再多也只在
  // 窗口内部滚动，不把整块屏幕吃掉（用户明确反馈 104 只时 605px 太高）。
  const ratioMax = Math.max(WIDGET_MIN_HEIGHT, Math.round(area.height * WIDGET_MAX_HEIGHT_RATIO));
  const max = Math.min(WIDGET_MAX_HEIGHT, ratioMax);
  const clamped = Math.min(Math.max(next, WIDGET_MIN_HEIGHT), max);
  const bounds = win.getBounds();
  if (Math.abs(bounds.height - clamped) < 2) return;
  win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: clamped });
}

// ---------------------------------------------------------------- 行情刷新
function resolveEntries() {
  if (!config || !config.codes.length) return [];
  const map = codetable.lookup(config.codes);
  return config.codes.map((key) => map.get(key)).filter(Boolean);
}

/** 任务栏行情条的数据来源：主要指数或我的自选。 */
function resolveTaskbarEntries() {
  const tb = (config && config.taskbar) || {};
  const count = Math.max(1, Math.min(20, Number(tb.count) || 5));
  let entries;
  if (tb.source === 'watch') {
    entries = resolveEntries();
  } else {
    const map = codetable.lookup(taskbar.INDEX_KEYS);
    entries = taskbar.INDEX_KEYS.map((key) => map.get(key)).filter(Boolean);
  }
  return entries.slice(0, count);
}

/**
 * 取这一批行情里最新的「行情时间」（腾讯字段 30 / 新浪日期+时间），
 * 而不是拉取时刻。周末和节假日上游不产生新数据，用拉取时间会把上一交易日的
 * 收盘价标成「刚刚更新」。任何一条没有行情时间时返回 null，由前端回退。
 */
function latestQuoteTime(quotes = []) {
  let best = null;
  let bestMs = 0;
  for (const q of quotes) {
    if (!q || !q.time) continue;
    const ms = Date.parse(q.time);
    if (!Number.isFinite(ms) || ms <= 0 || ms <= bestMs) continue;
    bestMs = ms;
    best = q.time;
  }
  return best;
}

async function refreshNow() {
  if (refreshing) return lastPayload;
  refreshing = true;
  const at = new Date().toISOString();
  try {
    const watchEntries = resolveEntries();
    const taskbarEntries = resolveTaskbarEntries();
    // 合并成一次请求，避免「浮窗 + 任务栏条」双倍流量
    const mergedMap = new Map();
    for (const entry of [...watchEntries, ...taskbarEntries]) {
      if (!mergedMap.has(entry.key)) mergedMap.set(entry.key, entry);
    }
    const merged = [...mergedMap.values()];

    if (!merged.length) {
      lastPayload = { quotes: [], error: null, at, dataAt: null, missing: [] };
      lastTaskbarPayload = { quotes: [], error: null, at, dataAt: null, missing: [] };
    } else {
      const result = await quotes.fetchQuotes(merged, { timeoutMs: 5000 });
      const byKey = new Map((result.quotes || []).map((q) => [q.key, q]));
      const pick = (entries) => entries.map((e) => byKey.get(e.key)).filter(Boolean);
      const dataAt = latestQuoteTime(result.quotes);
      lastPayload = {
        quotes: pick(watchEntries),
        error: result.error,
        at,
        dataAt,
        missing: result.missing,
      };
      lastTaskbarPayload = {
        quotes: pick(taskbarEntries),
        error: result.error,
        at,
        dataAt,
        missing: result.missing,
      };
    }
  } catch (err) {
    console.warn('[quotes] 刷新异常：', err);
    const message = `行情刷新异常：${err && err.message ? err.message : err}`;
    // 拉取失败时保留上一次的行情时间，别把旧数据的时间戳刷成「现在」。
    lastPayload = {
      quotes: lastPayload.quotes || [],
      error: message,
      at,
      dataAt: lastPayload.dataAt || null,
      missing: [],
    };
    lastTaskbarPayload = {
      quotes: lastTaskbarPayload.quotes || [],
      error: message,
      at,
      dataAt: lastTaskbarPayload.dataAt || null,
      missing: [],
    };
  } finally {
    refreshing = false;
  }
  pushQuotes();
  pushToTaskbar();
  return lastPayload;
}

function startRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  const ms = config && Number.isFinite(config.refreshMs) ? config.refreshMs : 2000;
  refreshTimer = setInterval(() => {
    refreshNow();
  }, ms);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  refreshNow();
}

function pushQuotes() {
  const win = getWidget();
  if (win) win.webContents.send('quotes', lastPayload);
  if (manageWindow && !manageWindow.isDestroyed()) {
    manageWindow.webContents.send('quotes', lastPayload);
  }
}

function pushConfig() {
  // 配色由 preload.js 直接订阅 'config' 应用，所以必须广播到所有窗口，
  // 不能只发浮窗和管理窗（快讯 / 板块 / 题材 / 热点池也要跟着换色）。
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('config', config);
  }
}

/** 非透明窗口的原生底色：避免浅色页面加载前闪一下深色。 */
const THEME_NATIVE_BG = {
  blue: '#f5f8fd',
  green: '#f4faf6',
  orange: '#fdf8f3',
  purple: '#f9f7fd',
};

function applyNativeTheme() {
  const widgetWin = getWidget();
  const taskbarWin = taskbar.getWindow();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win === widgetWin || win === taskbarWin) continue;
    try {
      win.setBackgroundColor(THEME_NATIVE_BG[config.theme] || THEME_NATIVE_BG.blue);
    } catch (_) {
      /* 某些平台不支持运行时改底色，忽略即可 */
    }
  }
}

// ---------------------------------------------------------------- 端侧快讯
function feedLogger(level, message) {
  if (level === 'warn') console.warn(`[feed] ${message}`);
  else console.log(`[feed] ${message}`);
}

function pushFeed() {
  if (!feedEngine) return;
  feedWindow.push(feedEngine.payload(200));
}

function openFeed() {
  feedWindow.open({
    preloadPath: PRELOAD,
    rendererDir: RENDERER_DIR,
    push: () => pushFeed(),
  });
}

// ---------------------------------------------------------------- 端侧板块
function sectorLogger(level, message) {
  if (level === 'warn') console.warn(`[sector] ${message}`);
  else console.log(`[sector] ${message}`);
}

function themeLogger(level, message) {
  if (level === 'warn') console.warn(`[theme] ${message}`);
  else console.log(`[theme] ${message}`);
}

function hotpoolLogger(level, message) {
  // 数据层（hotpool-pool / hotpool-ths / sentiment）用 logger(message) 单参；
  // 引擎自身用 logger(level, message)。两种调用都要能打出正文。
  const single = message === undefined;
  const text = single ? String(level) : String(message);
  const warn = !single && level === 'warn';
  if (warn) console.warn(`[hotpool] ${text}`);
  else console.log(`[hotpool] ${text}`);
}

/**
 * 装配板块引擎。所有抓取都在主进程，渲染层只显示。
 * token 只从环境变量注入（TENCENT_WESK_TOKEN / TENCENT_WESK_DEV_ID），
 * 缺失时 A4/A5 整体降级，成分股走同花顺 B1/B2 兜底。
 */
function createSectorEngine() {
  const cacheDir = app.getPath('userData');
  const limiter = sectorNet.createRateLimiter({ maxPerSec: 4, burst: 8 });
  const cache = sectorCache.createSectorCache({ dir: cacheDir, logger: sectorLogger });
  const client = sectorThs.createThsClient({ logger: sectorLogger });
  const fundflow = sectorThs.createThsFundFlow({
    cacheDir,
    logger: sectorLogger,
    limiter,
    client,
  });
  const directory = sectorSources.createSectorDirectory({
    cache,
    limiter,
    logger: sectorLogger,
    token: process.env.TENCENT_WESK_TOKEN || '',
    devId: process.env.TENCENT_WESK_DEV_ID || '',
  });
  return sectorEngine.createSectorEngine({
    cacheDir,
    logger: sectorLogger,
    limiter,
    cache,
    client,
    fundflow,
    directory,
    onPoll: () => {
      pushSector();
      autoPushTheme();
    },
  });
}

/**
 * 装配热点池引擎。抓取全部在主进程（数据层直连公开源），渲染层只显示。
 * 推荐顺序 getBillboard → getPool({billboard}) → getSentiment({pool}) 在引擎内部完成。
 */
function createHotpoolEngine() {
  return hotpoolEngine.createHotpoolEngine({
    cacheDir: app.getPath('userData'),
    logger: hotpoolLogger,
    onPoll: () => pushHotpool(),
  });
}

function pushSector() {
  if (!sector) return;
  sectorWindow.push(sector.payload(200));
}

/** 板块与题材共用一个窗口；view 决定打开后停在哪个视图。 */
function openSector(view) {
  sectorWindow.open({
    preloadPath: PRELOAD,
    rendererDir: RENDERER_DIR,
    view,
    push: () => {
      pushSector();
      // 题材视图不在启动页：补一份已算好的快照。首次加载由 theme.js 自己走 theme:list。
      if (sectorWindow.getView() === 'theme' && lastThemePayload) {
        sectorWindow.pushTheme(lastThemePayload);
      }
    },
  });
}

// ---------------------------------------------------------------- 端侧题材排行
/*
 * 题材排行数据层（theme-rank）自己不抓数据：池子来自静态清单 + 板块成分股缓存，
 * 行情走 quotes，**锚定板块的涨幅**由这里从板块引擎注入。
 *
 * boardPctOf / findBoardByName 的取数口径：
 *   · 只用 state.tabs（mapTencentSectorRow 的产物，含 sectorId/name/kind/changePct）；
 *   · tabs 没有的板块再退回 state.ranks 的原始行（bd_code/bd_name/bd_zdf）；
 *   · 排除 kind === 'style' | 'area'（风格 / 地区不是题材），两边都排除；
 *   · 拿不到就是 null —— 绝不拿池均涨幅 avgPct 冒充。
 */
const THEME_BOARD_EXCLUDED_KINDS = new Set(['style', 'area']);
const THEME_AUTO_PUSH_MS = 300000; // 窗口开着时，跟随板块轮询补推一次的下限间隔

let boardIndexCache = null;
let boardIndexCacheKey = '';

function sectorHasBoardRanks() {
  if (!sector || !sector.state) return false;
  const tabs = Array.isArray(sector.state.tabs) ? sector.state.tabs : [];
  return tabs.some((t) => t && Array.isArray(t.rows) && t.rows.length);
}

/** sectorId → { sectorId, name, kind, changePct }，按 lastPollAt/tabs 长度做进程内缓存。 */
function sectorBoardIndex() {
  const st = sector && sector.state ? sector.state : null;
  const key = st ? `${st.lastPollAt || 0}:${Array.isArray(st.tabs) ? st.tabs.length : 0}` : 'none';
  if (boardIndexCache && boardIndexCacheKey === key) return boardIndexCache;
  const index = new Map();
  const tabs = st && Array.isArray(st.tabs) ? st.tabs : [];
  for (const tab of tabs) {
    if (!tab || !Array.isArray(tab.rows)) continue;
    if (THEME_BOARD_EXCLUDED_KINDS.has(tab.key)) continue;
    for (const r of tab.rows) {
      if (!r || r.sectorId == null) continue;
      const id = String(r.sectorId);
      if (index.has(id)) continue;
      const pct = Number(r.changePct);
      index.set(id, {
        sectorId: id,
        name: String(r.name || ''),
        kind: String(r.kind || tab.key || ''),
        changePct: Number.isFinite(pct) ? pct : null,
      });
    }
  }
  // 兜底：ranks 里的原始腾讯行（bd_* 字段）。
  const ranks = st && st.ranks instanceof Map ? st.ranks : null;
  if (ranks) {
    for (const [kind, entry] of ranks) {
      if (THEME_BOARD_EXCLUDED_KINDS.has(kind)) continue;
      if (!entry || !Array.isArray(entry.rows)) continue;
      for (const item of entry.rows) {
        const row = item && item.row ? item.row : item;
        if (!row) continue;
        const id = String(row.bd_code || row.sectorId || '');
        if (!id || index.has(id)) continue;
        const pct = Number(row.bd_zdf);
        index.set(id, {
          sectorId: id,
          name: String(row.bd_name || ''),
          kind: String(item && item.kind ? item.kind : kind),
          changePct: Number.isFinite(pct) ? pct : null,
        });
      }
    }
  }
  boardIndexCache = index;
  boardIndexCacheKey = key;
  return index;
}

function boardMemberCount(sectorId) {
  const st = sector && sector.state ? sector.state : null;
  const members = st && st.members instanceof Map ? st.members : null;
  const list = members ? members.get(String(sectorId)) : null;
  return Array.isArray(list) ? list.length : null;
}

function boardPctFromSector(boardId) {
  if (boardId == null || boardId === '') return null;
  const hit = sectorBoardIndex().get(String(boardId));
  if (!hit) return null;
  const v = Number(hit.changePct);
  return Number.isFinite(v) ? v : null;
}

/** 名称找板块：先精确，再前后缀（与手机端同一优先级）。 */
function findBoardFromSector(name) {
  const key = String(name == null ? '' : name).trim();
  if (!key) return null;
  const index = sectorBoardIndex();
  let affix = null;
  for (const r of index.values()) {
    const bn = String(r.name || '').trim();
    if (!bn) continue;
    if (bn === key) {
      return {
        boardId: r.sectorId,
        boardName: bn,
        kind: r.kind || null,
        match: 'exact',
        changePct: boardPctFromSector(r.sectorId),
        constituentCount: boardMemberCount(r.sectorId),
      };
    }
    if (!affix && (bn.includes(key) || key.includes(bn))) affix = r;
  }
  if (affix) {
    return {
      boardId: affix.sectorId,
      boardName: String(affix.name || ''),
      kind: affix.kind || null,
      match: 'affix',
      changePct: boardPctFromSector(affix.sectorId),
      constituentCount: boardMemberCount(affix.sectorId),
    };
  }
  return null;
}

/**
 * 跑一次题材排行。带 onProgress：行情分批时往窗口推 {type:'progress'}，
 * 让冷启动建池（2,296 只 / 58 批）期间 UI 显示「构建中」而不是卡死。
 */
async function computeTheme(opts = {}) {
  if (!themeRanker) return null;
  lastThemeAutoPushAt = Date.now();
  const gen = ++themeGen;
  const payload = await themeRanker.getThemeRanking({
    sort: opts.sort || 'board',
    limit: Number.isFinite(opts.limit) ? opts.limit : 0,
    force: opts.force === true,
    onProgress: (p) => sectorWindow.pushTheme({ type: 'progress', gen, ...p }),
  });
  if (payload) payload.gen = gen;
  lastThemePayload = payload;
  return payload;
}

async function refreshTheme(opts = {}) {
  try {
    const payload = await computeTheme(opts);
    if (payload) sectorWindow.pushTheme(payload);
    return payload;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    console.warn(`[theme] 计算失败：${msg}`);
    return { ok: false, code: 'THEME_FAILED', error: msg, rows: [] };
  }
}

/** 窗口开着时跟随板块轮询补推（节流，避免每轮都重拉 2,296 只行情）。 */
function autoPushTheme() {
  // 题材与板块同窗：只有停在题材视图时才做低频补推，板块视图不白算。
  if (!sectorWindow.getWindow() || sectorWindow.getView() !== 'theme') return;
  const nowMs = Date.now();
  if (nowMs - lastThemeAutoPushAt < THEME_AUTO_PUSH_MS) return;
  void refreshTheme();
}

function openTheme() {
  openSector('theme');
  // 板块涨幅还没就绪：后台补一轮板块，回来后 autoPushTheme 会推给开着的窗口。
  if (!sectorHasBoardRanks() && sector) {
    void sector.poll({ force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------- 端侧热点池
function pushHotpool() {
  if (!hotpool) return;
  hotpoolWindow.push(hotpool.payload());
}

/** 四个菜单入口共用一个窗口，只切 tab。 */
function openHotpool(tab) {
  hotpoolWindow.open({
    preloadPath: PRELOAD,
    rendererDir: RENDERER_DIR,
    tab,
    push: () => pushHotpool(),
  });
}

// ---------------------------------------------------------------- AI 汇总
function aiLogger(level, message) {
  if (level === 'warn') console.warn(`[ai] ${message}`);
  else console.log(`[ai] ${message}`);
}

/** 组装给模型的最小上下文：只读现成快照，绝不在这里触发新抓取。 */
function buildAiSnapshot() {
  return aiContext.buildContext({
    feedPayload: feedEngine ? feedEngine.payload(200) : null,
    // 传全量板块行：ai-context 自己会降到涨 10 / 跌 5，但 conceptAmounts 需要按名回查
    // 任意被提到的概念（概念榜有 700+ 行，200 截断了电子鼻 / 空心杯电机这类）。
    sectorPayload: sector ? sector.payload(0) : null,
    themePayload: lastThemePayload,
    hotPayload: hotpool ? hotpool.payload() : null,
    quotesPayload: lastPayload,
    codes: config && config.codes,
  });
}

/** 龙虎榜/题材里的纯数字代码要补市场前缀才能在本地代码表里查到。 */
function isValidAiCode(code) {
  if (!code) return false;
  const key = String(code).trim();
  if (codetable.lookup([key]).size) return true;
  if (/^\d{6}$/.test(key)) {
    for (const prefix of ['sh', 'sz', 'bj']) {
      if (codetable.lookup([`${prefix}${key}`]).size) return true;
    }
  }
  return false;
}

function pushAiStatus() {
  if (!aiService) return;
  aiWindow.push({ type: 'status', status: aiService.status() });
}

/** 统一入口：无论手动按钮还是「打开时自动生成」，结果都推给窗口。 */
async function runAiSummary(opts) {
  if (!aiService) return null;
  // 题材排行不会在启动时自动算；生成汇总前补一次，否则上下文里 themes 永远为空。
  // 必须提前到 summary() 之前：ai.js 单飞锁住后不能再改快照。失败也不阻断汇总，
  // buildAiSnapshot 的 notes 会如实带上「题材快照不可用」。
  if (!lastThemePayload || lastThemePayload.ok === false) {
    try {
      await computeTheme({});
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      aiLogger('warn', `题材快照预热失败：${msg}`);
    }
  }
  const result = await aiService.summary(opts || {});
  aiWindow.push({ type: 'result', result });
  return result;
}

function openAi() {
  aiWindow.open({
    preloadPath: PRELOAD,
    rendererDir: RENDERER_DIR,
    push: () => pushAiStatus(),
  });
  // 自动生成是显式开关：打开窗口时补一份，绝不跟 2 秒行情循环耦合。
  if (config && config.ai && config.ai.auto && aiService) {
    void runAiSummary().catch(() => {});
  }
}

// ---------------------------------------------------------------- 管理窗口
function openManage(force) {
  if (manageWindow && !manageWindow.isDestroyed()) {
    manageWindow.focus();
    if (force) manageWindow.show();
    return;
  }
  manageWindow = new BrowserWindow({
    width: 660,
    height: 580,
    title: `管理自选 - ${APP_TITLE}`,
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  manageWindow.loadFile(path.join(RENDERER_DIR, 'manage.html'));
  console.log(`[manage] 已创建窗口 id=${manageWindow.id}`);
  manageWindow.on('close', () => console.warn('[manage] close 事件'));
  manageWindow.on('closed', () => {
    console.warn('[manage] 窗口已关闭');
    manageWindow = null;
  });
}

// ---------------------------------------------------------------- IPC
function ipcInit() {
  ipcMain.handle('config:get', () => config);
  ipcMain.handle('config:patch', (_event, patch) => updateConfig(patch || {}));
  ipcMain.handle('codetable:search', (_event, query, limit) =>
    codetable.search(String(query == null ? '' : query), limit),
  );
  ipcMain.handle('codetable:lookup', (_event, keys) => {
    const map = codetable.lookup(keys || []);
    return [...map.values()];
  });
  ipcMain.handle('quotes:refresh', () => refreshNow());
  // 端侧快讯：列表 / 立即刷新 / 打开窗口
  ipcMain.handle('feed:list', (_event, opts) => (feedEngine ? feedEngine.list(opts || {}) : null));
  ipcMain.handle('feed:refresh', async () => {
    if (!feedEngine) return null;
    await feedEngine.poll();
    return feedEngine.payload(200);
  });
  ipcMain.handle('feed:open', () => {
    openFeed();
    return true;
  });
  // 端侧板块：列表 / 立即刷新 / 打开窗口
  ipcMain.handle('sector:list', async (_event, opts) => (sector ? sector.list(opts || {}) : null));
  ipcMain.handle('sector:refresh', async () => {
    if (!sector) return null;
    const r = await sector.poll({ force: true });
    return r.payload;
  });
  ipcMain.handle('sector:open', () => {
    openSector();
    return true;
  });
  // 渲染层切视图时上报；主进程只在题材视图可见时做低频补推。
  ipcMain.on('sector:tab', (_event, view) => sectorWindow.setView(view));
  // 端侧题材排行：列表 / 立即重算 / 打开窗口（与板块共用一个窗口）。
  ipcMain.handle('theme:list', async (_event, opts) => {
    if (!themeRanker) return null;
    const payload = await computeTheme(opts || {});
    return { ok: !!payload, payload };
  });
  ipcMain.handle('theme:refresh', async (_event, opts) => {
    if (!themeRanker) return null;
    const payload = await refreshTheme(Object.assign({}, opts || {}, { force: true }));
    return { ok: true, payload };
  });
  ipcMain.handle('theme:open', () => {
    openTheme();
    return true;
  });
  // 端侧热点池：合并快照 / 立即刷新 / 打开窗口（四个菜单入口共用一个窗口）
  ipcMain.handle('hotpool:list', async (_event, opts) => {
    if (!hotpool) return null;
    const o = opts || {};
    if (o.force) await hotpool.poll({ force: true });
    else if (!hotpool.hasData() && !hotpool.isPolling()) await hotpool.poll({ force: true });
    return hotpool.list(o);
  });
  ipcMain.handle('hotpool:refresh', async () => {
    if (!hotpool) return null;
    const r = await hotpool.poll({ force: true });
    return r.payload || null;
  });
  ipcMain.handle('billboard:list', async (_event, opts) => {
    if (!hotpool) return null;
    const o = opts || {};
    if (o.force) await hotpool.poll({ force: true });
    else if (!hotpool.hasData() && !hotpool.isPolling()) await hotpool.poll({ force: true });
    return hotpool.list({ kind: 'billboard' });
  });
  ipcMain.handle('sentiment:get', async (_event, opts) => {
    if (!hotpool) return null;
    const o = opts || {};
    if (o.force) await hotpool.poll({ force: true });
    else if (!hotpool.hasData() && !hotpool.isPolling()) await hotpool.poll({ force: true });
    return hotpool.list({ kind: 'sentiment' });
  });
  ipcMain.handle('hotpool:open', () => {
    openHotpool('pool');
    return true;
  });
  ipcMain.handle('ladder:open', () => {
    openHotpool('ladder');
    return true;
  });
  ipcMain.handle('billboard:open', () => {
    openHotpool('billboard');
    return true;
  });
  ipcMain.handle('sentiment:open', () => {
    openHotpool('sentiment');
    return true;
  });
  // AI 汇总：返回值里永远不含 API Key，只回「是否配置 / 存储方式」。
  ipcMain.handle('ai:status', () => (aiService ? aiService.status() : null));
  ipcMain.handle('ai:test', (_event, opts) => (aiService ? aiService.testConnection(opts || {}) : null));
  ipcMain.handle('ai:models', (_event, opts) => (aiService ? aiService.listModels(opts || {}) : null));
  ipcMain.handle('ai:chat', async (_event, opts) => {
    if (!aiService) return null;
    const result = await aiService.chat(opts || {});
    aiWindow.push({ type: 'chat', result });
    return result;
  });
  ipcMain.handle('ai:chatHistory', () => (aiService ? aiService.chatHistory() : null));
  ipcMain.handle('ai:chatClear', () => (aiService ? aiService.chatClear() : null));
  ipcMain.handle('ai:summary', async (_event, opts) => runAiSummary(opts || {}));
  ipcMain.handle('ai:cancel', () => (aiService ? aiService.cancel() : { ok: false }));
  ipcMain.handle('ai:setKey', (_event, key) => (aiService ? aiService.setApiKey(key) : { ok: false }));
  ipcMain.handle('ai:open', () => {
    openAi();
    return true;
  });
  ipcMain.handle('manage:open', () => {
    openManage(true);
    return true;
  });
  ipcMain.handle('widget:hide', () => {
    hideWidget();
    return true;
  });
  ipcMain.handle('clickthrough:set', (_event, value) => {
    setClickThrough(value);
    return clickThrough;
  });
  ipcMain.handle('debug:state', async () => {
    const win = getWidget();
    // 浮窗滚动区指标：验证「内容超出最大高度时内部滚动」用。
    let widgetScroll = null;
    if (win && !win.isDestroyed()) {
      try {
        widgetScroll = await win.webContents.executeJavaScript(
          '(() => { const s = document.getElementById("scroll"); const r = document.getElementById("rows");' +
            ' if (!s) return null;' +
            ' return { rows: r ? r.childElementCount : 0, scrollHeight: s.scrollHeight,' +
            ' clientHeight: s.clientHeight, scrollable: s.scrollHeight > s.clientHeight + 1,' +
            ' scrollTop: s.scrollTop }; })()',
          true,
        );
      } catch (_) {
        widgetScroll = null;
      }
    }
    return {
      title: APP_TITLE,
      platform: process.platform,
      isPackaged: app.isPackaged,
      userData: app.getPath('userData'),
      configPath: configStore.configPath(),
      config,
      clickThrough,
      alwaysOnTop,
      hotkeys: hotkeysState(),
      tray: Boolean(tray && !tray.isDestroyed()),
      widget: Boolean(win),
      widgetAlwaysOnTop: win ? win.isAlwaysOnTop() : null,
      widgetVisible: win ? win.isVisible() : null,
      widgetBounds: win ? win.getBounds() : null,
      widgetScroll,
      widgetOpacity: win ? win.getOpacity() : null,
      taskbar: taskbar.describe(config),
      codetableCount: codetable.getRecords().length,
      feed: feedEngine ? feedEngine.status() : null,
      sector: sector ? sector.status() : null,
      hotpool: hotpool ? hotpool.status() : null,
      theme: {
        ready: Boolean(themeRanker),
        windowOpen: Boolean(sectorWindow.getWindow()) && sectorWindow.getView() === 'theme',
        cache: themeRanker ? themeRanker.cacheStatus() : null,
        last: lastThemePayload
          ? {
              ok: lastThemePayload.ok,
              code: lastThemePayload.code,
              sort: lastThemePayload.sort,
              rows: Array.isArray(lastThemePayload.rows) ? lastThemePayload.rows.length : 0,
              at: lastThemePayload.at,
              stats: lastThemePayload.stats || null,
              boardAnchored: lastThemePayload.rows
                ? lastThemePayload.rows.filter((r) => r.boardMatch !== 'miss').length
                : 0,
              boardMiss: lastThemePayload.rows
                ? lastThemePayload.rows.filter((r) => r.boardMatch === 'miss').length
                : 0,
            }
          : null,
      },
      versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
    };
  });
  ipcMain.on('widget:content-height', (_event, height) => applyContentHeight(height));
}

// ipcInit 需要在窗口创建前注册，这里提前调用（不依赖窗口）
ipcInit();
