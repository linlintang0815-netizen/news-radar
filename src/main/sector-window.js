'use strict';

/**
 * 「板块 / 题材」窗口 —— 普通 BrowserWindow（非浮窗），照 src/main/feed-window.js 的形状。
 *
 * 一个窗口两个视图：板块 / 题材排行。托盘菜单的两个入口都开这同一个窗口，
 * 只是切到不同视图 —— 两者本就共用板块引擎，题材的锚定涨幅也取自板块快照。
 * 宽度按题材表（7 列）取 900×660，板块表在宽窗下同样舒展。
 *
 * 数据仍全部在主进程（板块 / 题材引擎），这里只负责显示 + 切视图 + 转发推送。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

const DEFAULT_PRELOAD = path.join(__dirname, '..', 'preload.js');
const DEFAULT_RENDERER_DIR = path.join(__dirname, '..', 'renderer');

const VIEWS = ['sector', 'theme'];

let win = null;
let currentView = 'sector';

function normalizeView(view) {
  return VIEWS.includes(view) ? view : 'sector';
}

/** 只更新主进程记录的当前视图，不回发给渲染层（避免和渲染层自己上报形成回环）。 */
function setView(view) {
  currentView = normalizeView(view);
  return currentView;
}

function getView() {
  return currentView;
}

function open(deps = {}) {
  setView(deps.view);
  const view = currentView;
  if (win && !win.isDestroyed()) {
    win.focus();
    win.webContents.send('sector:switch', { view });
    if (deps.push) deps.push();
    return win;
  }
  win = new BrowserWindow({
    width: 900,
    height: 660,
    title: '板块 / 题材 - 选股王桌面版',
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#f5f8fd',
    webPreferences: {
      preload: deps.preloadPath || DEFAULT_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(deps.rendererDir || DEFAULT_RENDERER_DIR, 'sector.html'));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('sector:switch', { view });
    if (deps.push) deps.push();
  });
  return win;
}

function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

function push(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('sector', payload);
}

/** 题材引擎的快照 / 进度同样走这个窗口的 'theme' 通道。 */
function pushTheme(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('theme', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, pushTheme, setView, getView, destroy, VIEWS };
