'use strict';

/**
 * 任务栏行情条 —— 第二个窗口。
 *
 * 做法是「贴边仿真」：用 screen 的 bounds 与 workArea 之差判断任务栏在哪条边，
 * 再把一条 30px 厚的细窗贴到那条边的内侧。不是真嵌入（真嵌入需要 Win32
 * FindWindowW("Shell_TrayWnd") + CreateWindowExW + SetParent，见 README 已知限制）。
 *
 * 窗口：frame:false / transparent:true / alwaysOnTop('screen-saver') /
 *       skipTaskbar:true / resizable:false / movable:false
 * 内容：指数或自选前 N 只（名称 + 现价 + 涨幅），超出自动横向滚动。
 */

const path = require('path');
const { BrowserWindow, screen } = require('electron');

/** 细条厚度（px）。贴上下边时是高度，贴左右边时是宽度。 */
const THICKNESS = 30;

/**
 * Windows 对顶层窗口有「最小跟踪尺寸」约束（本机实测 SM_CYMINTRACK / SM_CXMINTRACK
 * 约为 39 / 136 CSS px）。Electron 的 frameless + transparent 窗口在创建时会被
 * 钳到该下限：本机实测请求 1463×30 会被创建成约 1466×40，随后用 setBounds 可以
 * 压到约 1463×37（横向边）/ 32（纵向边）。
 *
 * 因此这里把 THICKNESS 作为「目标厚度」：贴边位置（x/y）是精确的，厚度会比 30 略厚
 * 几像素。这是平台限制，不是定位逻辑的问题；verify.json 里同时记录期望值与实际值。
 */
const MIN_THICKNESS_NOTE = 'Windows minimum tracking size clamps the strip to ~32-37px';

/** 指数来源的候选代码（按顺序取前 N 个存在的） */
const INDEX_KEYS = Object.freeze([
  'sh000001', // 上证指数
  'sz399001', // 深证成指
  'sz399006', // 创业板指
  'sh000688', // 科创50
  'sh000300', // 沪深300
  'sh000016', // 上证50
  'sz399005', // 中小100
]);

const EDGE_LABELS = Object.freeze({
  auto: '自动',
  top: '上',
  bottom: '下',
  left: '左',
  right: '右',
});

let win = null;
let deps = null;
let lastEdge = null;
let lastDisplayId = null;
/** 最近一次定位所用的配置，供 did-finish-load 回调重新贴边使用 */
let currentConfig = null;

// ---------------------------------------------------------------- 定位
/** 判断任务栏在哪条边：bounds - workArea 的差值就是任务栏占的条带。 */
function detectEdge(display) {
  const b = (display && display.bounds) || { x: 0, y: 0, width: 0, height: 0 };
  const w = (display && display.workArea) || b;
  const gaps = {
    top: Math.max(0, w.y - b.y),
    bottom: Math.max(0, b.y + b.height - (w.y + w.height)),
    left: Math.max(0, w.x - b.x),
    right: Math.max(0, b.x + b.width - (w.x + w.width)),
  };
  let best = 'bottom'; // Windows 任务栏默认在底部，四条边都没有落差时按底部处理
  let bestGap = 0;
  for (const edge of ['bottom', 'top', 'left', 'right']) {
    if (gaps[edge] > bestGap) {
      bestGap = gaps[edge];
      best = edge;
    }
  }
  return { edge: best, gaps };
}

function pickDisplay(configuredId) {
  const displays = screen.getAllDisplays();
  if (!displays.length) return screen.getPrimaryDisplay();
  if (Number.isFinite(configuredId)) {
    const found = displays.find((d) => d.id === configuredId);
    if (found) return found;
  }
  return screen.getPrimaryDisplay();
}

/**
 * 计算细条的落点。
 * 上下边：贴可用区的下沿/上沿（即任务栏的内侧），长度默认铺满可用区宽度。
 * 左右边：贴可用区的右沿/左沿，长度默认铺满可用区高度。
 */
function computeBounds(display, edge, length) {
  const b = display.bounds;
  const w = display.workArea;
  const horizontal = edge === 'top' || edge === 'bottom';
  if (horizontal) {
    const avail = Math.max(0, w.width);
    const len = length > 0 ? Math.min(length, avail) : avail;
    const x = w.x + Math.round((avail - len) / 2);
    const y = edge === 'top' ? w.y : w.y + w.height - THICKNESS;
    return { x, y, width: len, height: THICKNESS };
  }
  const avail = Math.max(0, w.height);
  const len = length > 0 ? Math.min(length, avail) : avail;
  const y = w.y + Math.round((avail - len) / 2);
  const x = edge === 'left' ? w.x : w.x + w.width - THICKNESS;
  return { x, y, width: THICKNESS, height: len };
}

function resolveEdge(tb, display) {
  if (tb && tb.edge && tb.edge !== 'auto') return tb.edge;
  return detectEdge(display).edge;
}

function expectedBounds(config) {
  const tb = (config && config.taskbar) || {};
  const display = pickDisplay(tb.displayId);
  const detected = detectEdge(display);
  const edge = resolveEdge(tb, display);
  const bounds = computeBounds(display, edge, tb.width);
  return {
    display: {
      id: display.id,
      bounds: display.bounds,
      workArea: display.workArea,
      scaleFactor: display.scaleFactor,
    },
    detectedEdge: detected.edge,
    detectedGaps: detected.gaps,
    edge,
    bounds,
    thickness: THICKNESS,
    vertical: edge === 'left' || edge === 'right',
  };
}

// ---------------------------------------------------------------- 窗口
function create(depsObj, config) {
  destroy();
  deps = depsObj || {};
  currentConfig = config || null;
  const tb = (config && config.taskbar) || {};
  const display = pickDisplay(tb.displayId);
  lastDisplayId = display.id;
  lastEdge = resolveEdge(tb, display);
  const bounds = computeBounds(display, lastEdge, tb.width);

  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: depsObj.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 创建时 Windows 会按最小跟踪尺寸把窗口撑大（实测 30px 会被撑到 40px），
  // 这里立刻 setBounds 一次，把它压到平台允许的最薄（实测约 37px / 32px）。
  win.setBounds(bounds);
  win.loadFile(path.join(depsObj.rendererDir, 'taskbar.html'));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('did-finish-load', () => {
    // 页面加载完成后 Chromium 可能再按内容重算一次尺寸，这里按「当前配置」重新贴边。
    // 注意要用 currentConfig 而不是闭包里的 bounds：窗口可能在启动时就建好
    // （沿用上次的 edge），之后配置才变化，闭包里的旧 bounds 会把新位置覆盖掉。
    if (currentConfig) reposition(currentConfig);
    if (deps && typeof deps.push === 'function') deps.push();
  });
  return win;
}

function destroy() {
  if (win && !win.isDestroyed()) {
    try {
      win.destroy();
    } catch (_) {
      /* ignore */
    }
  }
  win = null;
  lastEdge = null;
  lastDisplayId = null;
  currentConfig = null;
}

function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

/** 最近一次定位所用的边（create / reposition 时更新）。 */
function currentEdge() {
  return lastEdge;
}

function reposition(config) {
  const current = getWindow();
  if (!current) return null;
  currentConfig = config || currentConfig;
  const tb = (currentConfig && currentConfig.taskbar) || {};
  const display = pickDisplay(tb.displayId);
  lastDisplayId = display.id;
  lastEdge = resolveEdge(tb, display);
  const bounds = computeBounds(display, lastEdge, tb.width);
  const before = current.getBounds();
  if (
    before.x === bounds.x &&
    before.y === bounds.y &&
    before.width === bounds.width &&
    before.height === bounds.height
  ) {
    return bounds;
  }
  current.setBounds(bounds);
  return bounds;
}

function describe(config) {
  const info = expectedBounds(config);
  const current = getWindow();
  return {
    supported: true,
    thickness: THICKNESS,
    edgeLabels: EDGE_LABELS,
    indexKeys: INDEX_KEYS,
    enabled: Boolean(config && config.taskbar && config.taskbar.enabled),
    window: Boolean(current),
    windowBounds: current ? current.getBounds() : null,
    lastEdge,
    lastDisplayId,
    expected: info,
  };
}

module.exports = {
  THICKNESS,
  INDEX_KEYS,
  EDGE_LABELS,
  detectEdge,
  pickDisplay,
  computeBounds,
  resolveEdge,
  expectedBounds,
  create,
  destroy,
  getWindow,
  currentEdge,
  reposition,
  describe,
};
