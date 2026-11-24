'use strict';

/**
 * 「热点池」窗口 —— 普通 BrowserWindow（非浮窗），照 src/main/sector-window.js 的形状。
 *
 * 一个窗口四个 tab：热点池 / 连板梯队 / 龙虎榜 / 情绪。
 * 托盘菜单有四个入口（热点池… / 连板梯队… / 龙虎榜… / 情绪…），都开这同一个窗口，
 * 只是切到不同 tab —— 避免开四个几乎一样的窗口。
 *
 * 数据本身在主进程的 hotpool 引擎里，这里只负责显示 + 主动要一次刷新。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

const DEFAULT_PRELOAD = path.join(__dirname, '..', 'preload.js');
const DEFAULT_RENDERER_DIR = path.join(__dirname, '..', 'renderer');

const TABS = ['pool', 'ladder', 'billboard', 'sentiment'];

let win = null;
let currentTab = 'pool';

function normalizeTab(tab) {
  return TABS.includes(tab) ? tab : 'pool';
}

function open(deps = {}) {
  const tab = normalizeTab(deps.tab);
  currentTab = tab;
  if (win && !win.isDestroyed()) {
    win.focus();
    win.webContents.send('hotpool:switch', { tab });
    if (deps.push) deps.push();
    return win;
  }
  win = new BrowserWindow({
    width: 900,
    height: 660,
    title: '热点池 - 选股王桌面版',
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: deps.preloadPath || DEFAULT_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(deps.rendererDir || DEFAULT_RENDERER_DIR, 'hotpool.html'));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('hotpool:switch', { tab: currentTab });
    if (deps.push) deps.push();
  });
  return win;
}

function getWindow() {
  return win && !win.isDestroyed() ? win : null;
}

/** 菜单切 tab：窗口已开就发消息，没开就下次 open 时带上。 */
function switchTab(tab) {
  const t = normalizeTab(tab);
  currentTab = t;
  const w = getWindow();
  if (w) w.webContents.send('hotpool:switch', { tab: t });
  return t;
}

function push(payload) {
  const w = getWindow();
  if (!w) return;
  w.webContents.send('hotpool', payload);
}

function destroy() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

module.exports = { open, getWindow, push, switchTab, destroy, TABS };
